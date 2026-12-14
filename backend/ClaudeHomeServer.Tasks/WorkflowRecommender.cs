using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// B4a (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §5): рекомендатель маршрута фичи.
// Вход — Title/Description эпика плюс каталог доступных шаблонов (глобальные и проекта) из
// WorkflowTemplateStore; вызов — дешёвый one-shot места feature-workflow-recommend. Паттерн
// тот же, что у TaskDedup и PlanMapService: «модель отвечает JSON, сервер режет по белым
// спискам», наружу — только отрезанное.
//
// Белый список 1: templateId обязан быть id из переданного каталога (урок дедупа: выдуманный
// id ведёт в пустоту). Белый список 2: skipped — только id этапов ВЫБРАННОГО шаблона с
// Presence=optional (ключ этапа = s.Id ?? s.Role, R-B4a Major 1: у линейных шаблонов id этапа
// равен роли, у графовых — свой slug; Skipped читается дальше именно по id — WorkflowGraph.States):
// этап «on» снять нельзя, а этапа «off» в маршруте и нет. Всё остальное
// отбрасывается; мусор/сбой модели — предложения нет, без исключения: рекомендация улучшает
// создание фичи, её отсутствие — обычное рабочее состояние (маршрут выбирает человек).
//
// M2 (правило Андрея): предложение несёт «нужен ли человек» (NeedsHuman) и причину сомнения
// (DoubtReason, белый список 3 — WorkflowDoubtReasons). Разбор fail-closed: false — только
// явный ответ модели без допустимой причины; мусорный или неполный ответ = «нужен человек».
//
// Каталог в промпте — id/роль/presence/«после» каждого этапа после WorkflowGraph.Normalize
// (G5): модель видит граф, а не список ролей, и отвечает id этапа. Белые списки проверяются по
// каталогу, перечитанному ПОСЛЕ ответа: правка или удаление шаблона, пока модель думала,
// снимают и его id, и весь чужой шаблон, а не оставляют в предложении несуществующий этап.
//
// И7: пишет ТОЛЬКО epic.WorkflowProposal и только через TaskManager.SetWorkflowProposal;
// epic.Workflow не трогает никогда. К приходу ответа человек уже подтвердил маршрут —
// предложение не пишется: решение человека старше. Предложение — целый объект под замком
// маршрута, поэтому два параллельных подбора одного эпика оставляют в эпике предложение
// одного из вызовов целиком, а не смесь полей.
// projects (B5, фича «Запрещённые провайдеры в локальных проектах») — опциональный стор
// проектов: по нему выставляется признак локального проекта (тексты эпика локального
// проекта не должны уходить к запрещённому провайдеру). Без него поведение как до фичи.
public sealed class WorkflowRecommender(
    TaskManager tasks, WorkflowTemplateStore templates, IConfiguration config,
    Llm.ICheapTextRunner cheap, ILogger<WorkflowRecommender>? log = null,
    IProjectManager? projects = null)
{
    // Длина Description в промпте (контракт места): описание длиннее этого вытесняет из окна
    // каталог шаблонов — его хвост Ollama режет молча, и модель начинает выдумывать id
    public const int MaxDescriptionChars = 8000;

    // S-RC: длина причины по optional-этапу (WorkflowProposal.StageReasons). Длиннее — режем.
    public const int MaxStageReasonChars = 120;

    // Возвращает записанное предложение либо null: эпика нет/он не эпик/не принадлежит
    // владельцу, маршрут уже подтверждён, каталога нет, сбой или мусор ответа. Наружу
    // исключение модели не уходит никогда (кроме осознанной отмены вызывающим).
    public async Task<WorkflowProposal?> RecommendAsync(string epicId, string ownerId, CancellationToken ct) =>
        (await RecommendWithReasonAsync(epicId, ownerId, ct)).Proposal;

    // B03: причины, по которым предложения нет (для proposal.state='none' на REST).
    // no_answer — модель не ответила (пустой каталог, сбой, пустой ответ); invalid — ответ не разобран
    // или не прошёл белые списки.
    public const string ReasonNoAnswer = "no_answer";
    public const string ReasonInvalid = "invalid";

    public readonly record struct RecommendOutcome(WorkflowProposal? Proposal, string? Reason);

    // Reason заполнен только когда подбор реально был и не дал маршрута; «уже подтверждён»,
    // «эпика нет» — Reason null и Proposal null (предложения не нужно).
    public async Task<RecommendOutcome> RecommendWithReasonAsync(string epicId, string ownerId, CancellationToken ct)
    {
        var epic = tasks.GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature || epic.OwnerId != ownerId) return default;
        // Устаревшее: маршрут уже подтверждён человеком — предложения не нужно (И7)
        if (epic.Workflow is not null) return default;

        var catalog = templates.List(epic.ProjectId);
        if (catalog.Count == 0) return new(null, ReasonNoAnswer);

        // B5: проект эпика — локальный ли (ProjectCapabilities, сторож G10): шаг
        // запрещённого провайдера в цепочке раннера пропускается
        var localProject = projects is not null
            && epic.ProjectId is { } pid
            && projects.GetById(pid) is { } project
            && ProjectCapabilities.IsDeviceBound(project);
        string raw;
        try
        {
            raw = await cheap.RunAsync(Llm.LocalActionCatalog.FeatureWorkflowRecommend,
                BuildPrompt(epic, catalog), config["Tasks:AiModel"] ?? "haiku", ownerId,
                jsonFormat: "json", localProject: localProject, ct: ct);
        }
        // Отмена — не сбой модели, осознанный обрыв вызывающим: наверх, как в PlanMapService
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex)
        {
            log?.LogWarning(ex, "feature-workflow-recommend {Epic}: вызов модели не удался — предложения нет", epicId);
            return new(null, ReasonNoAnswer);
        }

        // Каталог перечитываем ПОСЛЕ ответа: шаблон могли править или удалить, пока модель думала.
        // Белый список тогда строится по теперешним id этапов — id, которого в шаблоне уже нет,
        // в предложение не попадает (предложение, ссылающееся на снятый этап, подтверждается
        // отказом на ручке B4b, а не тихим пропуском).
        if (string.IsNullOrWhiteSpace(raw)) return new(null, ReasonNoAnswer);
        var proposal = ParseAndCut(raw, templates.List(epic.ProjectId));
        if (proposal is null)
        {
            log?.LogInformation("feature-workflow-recommend {Epic}: ответ модели не разобран или не прошёл белые списки", epicId);
            return new(null, ReasonInvalid);
        }

        // Пока ждали ответ, человек мог подтвердить маршрут: перечитываем эпик и не пишем
        // поверх решения человека. Запись — целым объектом под замком маршрута (SetWorkflowProposal)
        var current = tasks.GetById(epicId);
        if (current is null || current.Workflow is not null) return default;

        proposal.ProposedAt = DateTime.UtcNow;
        if (tasks.SetWorkflowProposal(epicId, proposal) is null) return default;
        log?.LogInformation("feature-workflow-recommend {Epic}: предложен шаблон {Template} (снято: {Skipped})",
            epicId, proposal.TemplateId, proposal.Skipped.Count);
        return new(proposal, null);
    }

    // M3 (правило Андрея: очевидный выбор модель подтверждает сама): авто-подтверждение предложения.
    // «Очевидно» = человек не нужен, причины сомнения нет и снят не больше чем interview-этап
    // (S-RC, I4: снятие interview — не сомнение и авто-подтверждение не блокирует; снятие любого
    // другого этапа блокирует, как раньше). Шаблон берётся из каталога заново — его могли удалить,
    // пока модель думала (тогда предложение остаётся человеку). Запись — тем же единственным
    // писателем ConfirmWorkflow, с проверкой «маршрута нет» под его замком: маршрут, подтверждённый
    // человеком, не затирается никогда. Возвращает эпик либо null.
    //
    // Это путь ВЫКЛЮЧЕННОЙ оси feature-workflow-auto-confirm (OFF, прежнее поведение): под включённой
    // оси вызывается AutoConfirm ниже.
    public TaskItem? TryAutoConfirm(string epicId, WorkflowProposal proposal)
    {
        if (proposal.NeedsHuman || proposal.DoubtReason is not null) return null;
        var epic = tasks.GetById(epicId);
        if (epic is null) return null;

        var entry = FindProposalTemplate(epic, proposal);
        if (entry is null) return null;

        // S-RC (I4): из Skipped допустим только ключ interview-этапа выбранного шаблона (ключ —
        // его id, как в Skipped; у линейного шаблона id = роль). Снятие ЛЮБОГО другого этапа —
        // как раньше: блокирует авто-подтверждение. Чужой ключ (этапа нет в шаблоне) тоже блокирует.
        var interviewKeys = entry.Template.Stages
            .Where(s => s.Role == TaskRoles.Interview)
            .Select(StageKey)
            .ToHashSet(StringComparer.Ordinal);
        if (proposal.Skipped.Any(k => !interviewKeys.Contains(k))) return null;

        var workflow = new FeatureWorkflow
        {
            TemplateId = entry.Template.Id,
            Scope = proposal.Scope,
            // Снятие interview доезжает в маршрут: авто-подтверждение подтверждает выбор модели
            Stages = WorkflowGraph.Resolve(entry.Template, proposal.Skipped),
            Skipped = proposal.Skipped.ToList(),
            ConfirmedVersion = entry.Template.Version,
            ConfirmedAt = DateTime.UtcNow,
            ConfirmedByUser = false,
            AutoConfirmed = true,
        };
        var written = tasks.ConfirmWorkflow(epicId, workflow, onlyIfUnconfirmed: true);
        if (written is not null)
            log?.LogInformation("feature-workflow-recommend {Epic}: маршрут подтверждён автоматически, шаблон {Template}",
                epicId, entry.Template.Id);
        return written;
    }

    // Исход авто-выбора (B1, разрез 6c51a42a §1): вызывающий обязан отличить «записали» от
    // «человек успел раньше» — о втором говорить как о выборе модели было бы ложью.
    public enum AutoOutcome { None, Written, Already }

    // B1 (разрез 6c51a42a §1, включённая ось владельца): маршрут фичи получает автоматический
    // исход всегда, трёх видов:
    //   model   — разобранное предложение без «нужен человек» и без причины сомнения; шаблон жив
    //             в каталоге по теперешней версии; снимаются РОВНО те optional-этапы, что прошли
    //             белые списки (снятие optional-этапа само по себе — не сомнение, новое правило).
    //   default — канонический «Полный цикл» из кода: needsHuman, причина сомнения, пустой или
    //             неразобранный ответ, сбой модели, неизвестный/удалённый шаблон.
    //   human   — здесь не пишется никогда: человек подтвердил раньше, его решение старше (Already).
    // Второй вызов модели — не делается: default строится из BuiltInPreset(FullCycleKey) и
    // WorkflowGraph.Resolve(preset, []), а не из ответа модели. Запись — только ConfirmWorkflow
    // (И7) с проверкой «маршрута нет» под его замком и с источником: производные
    // ConfirmedByUser/AutoConfirmed и pending-отчёт ставит TaskManager, не этот класс.
    // Ось читается через TaskManager.WorkflowAutoConfirmEnabled — единственная точка этой оси.
    public AutoOutcome AutoConfirm(string epicId, string ownerId, WorkflowProposal? proposal)
    {
        var epic = tasks.GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature || epic.OwnerId != ownerId) return AutoOutcome.None;
        if (!tasks.WorkflowAutoConfirmEnabled(ownerId)) return AutoOutcome.None;

        FeatureWorkflow workflow;
        string source;
        // Годное предложение: «человек не нужен» и причины сомнения нет (снять этап — не сомнение).
        var chosen = proposal is { NeedsHuman: false, DoubtReason: null } p ? p : null;
        var entry = chosen is null ? null : FindProposalTemplate(epic, chosen);
        if (chosen is not null && entry is not null)
        {
            workflow = new FeatureWorkflow
            {
                TemplateId = entry.Template.Id,
                Scope = chosen.Scope,
                // Снятия модели доезжают в маршрут: это её выбор, отрезанный белыми списками.
                Stages = WorkflowGraph.Resolve(entry.Template, chosen.Skipped),
                Skipped = chosen.Skipped.ToList(),
                ConfirmedVersion = entry.Template.Version,
                ConfirmedAt = DateTime.UtcNow,
            };
            source = WorkflowConfirmationSources.Model;
        }
        else
        {
            // Default-ветка: полный цикл из кода — с design и остальными этапами, без снятий и без
            // зависимости от того, что (не) ответила модель. Проектный форк «Полного цикла» (например,
            // с локальным ревью вместо облачного), помеченный PreferForNewFeatures, — тоже вариант по
            // умолчанию: default-исход ведёт в форк, а не в глобальный пресет (задача 8c479ca1,
            // доработка по ревью 375311f0). Без пометки default прежний — глобальный «Полный цикл».
            var presetEntry = new WorkflowTemplateEntry(WorkflowTemplateScope.Global, null,
                WorkflowTemplateStore.BuiltInPreset(WorkflowTemplateStore.FullCycleKey));
            var chosenDefault = PreferProjectFork(presetEntry, templates.List(epic.ProjectId));
            workflow = new FeatureWorkflow
            {
                TemplateId = chosenDefault.Template.Id,
                Scope = chosenDefault.Scope == WorkflowTemplateScope.Project ? "project" : "global",
                Stages = WorkflowGraph.Resolve(chosenDefault.Template, []),
                Skipped = [],
                ConfirmedVersion = chosenDefault.Template.Version,
                ConfirmedAt = DateTime.UtcNow,
            };
            source = WorkflowConfirmationSources.Default;
        }

        // К приходу ответа человек мог подтвердить маршрут: проверка и запись — под замком
        // ConfirmWorkflow, здесь ничего не перечитывается ради «успели или нет».
        var written = tasks.ConfirmWorkflow(epicId, workflow, onlyIfUnconfirmed: true, source);
        if (written is null)
            return tasks.GetById(epicId)?.Workflow is not null ? AutoOutcome.Already : AutoOutcome.None;

        log?.LogInformation("feature-workflow-recommend {Epic}: маршрут подтверждён автоматически ({Source}), шаблон {Template} (снято: {Skipped})",
            epicId, source, workflow.TemplateId, workflow.Skipped.Count);
        return AutoOutcome.Written;
    }

    // Шаблон предложения по ТЕПЕРЕШНЕМУ каталогу (его могли править или удалить, пока модель думала):
    // несуществующего шаблона в авто-выборе быть не может — тогда это default-ветка.
    private WorkflowTemplateEntry? FindProposalTemplate(TaskItem epic, WorkflowProposal proposal)
    {
        var scope = proposal.Scope == "project" ? WorkflowTemplateScope.Project : WorkflowTemplateScope.Global;
        return templates.List(epic.ProjectId)
            .FirstOrDefault(e => e.Template.Id == proposal.TemplateId && e.Scope == scope);
    }

    // Проектный вариант выбранного глобального шаблона (задача 8c479ca1, доработка по ревью
    // 375311f0): проектный форк, чей BasedOn указывает на id выбранного глобального шаблона И
    // который помечен PreferForNewFeatures. Пометка — узкий opt-in владельца проекта: без неё
    // форк ничего не меняет, поэтому другие проекты с единственным форком остаются на прежнем
    // выборе. Из помеченных форков берём, только если он РОВНО ОДИН: два и более сравнимы —
    // выбор неочевиден, остаётся глобальный (решает человек). Проект без помеченных форков
    // ничего не меняет; выбранный проектный шаблон возвращается как есть.
    private static WorkflowTemplateEntry PreferProjectFork(
        WorkflowTemplateEntry chosen, IReadOnlyList<WorkflowTemplateEntry> catalog)
    {
        if (chosen.Scope != WorkflowTemplateScope.Global) return chosen;
        var forks = catalog
            .Where(e => e.Scope == WorkflowTemplateScope.Project
                && e.Template.PreferForNewFeatures
                && e.Template.BasedOn?.TemplateId == chosen.Template.Id)
            .ToList();
        return forks.Count == 1 ? forks[0] : chosen;
    }

    private string BuildPrompt(TaskItem epic, IReadOnlyList<WorkflowTemplateEntry> catalog)
    {
        var sb = new StringBuilder();
        sb.AppendLine("Подбери шаблон процесса (маршрут этапов) для фичи ниже по её названию и описанию.");
        sb.AppendLine("Ответь ТОЛЬКО JSON-объектом без пояснений и без markdown-обёртки:");
        sb.AppendLine("{\"templateId\":\"<id шаблона>\",\"skipped\":[\"<id этапа, который снимаем>\"],\"rationale\":\"одно предложение почему\",");
        sb.AppendLine("\"stageReasons\":{\"<id этапа>\":\"короткая причина (до 120 знаков)\"},");
        sb.AppendLine("\"needsHuman\":true|false,\"doubtReason\":\"<одно из no-fit|ambiguous|custom-route|low-confidence>\"}");
        sb.AppendLine("templateId — строго один из id списка ниже, не выдумывай его.");
        sb.AppendLine("skipped — только id этапов, помеченные presence=optional у выбранного шаблона (id — первое поле в");
        sb.AppendLine("скобках этапов), если по описанию фичи они не нужны (маленькая правка — снять design и qa);");
        sb.AppendLine("если снимать нечего — пустой массив.");
        sb.AppendLine("этапы с presence=on снять нельзя.");
        sb.AppendLine("stageReasons — короткая причина (до 120 знаков) по КАЖДОМУ optional-этапу выбранного шаблона:");
        sb.AppendLine("почему этап снят или почему оставлен. Этапы с presence=on в stageReasons не включай.");
        sb.AppendLine("«после=[…]» — id предшественников этапа: несколько этапов с одним «после» идут параллельно,");
        sb.AppendLine("снять такой этап — значит убрать одну из веток, остальные останутся связны.");
        sb.AppendLine("needsHuman=false — если ровно один шаблон из списка явно подходит по описанию фичи.");
        sb.AppendLine("Снять optional-этап по описанию — обычный выбор маршрута, а не сомнение: само снятие");
        sb.AppendLine("человека не зовёт. Иначе needsHuman=true и doubtReason — причина сомнения,");
        sb.AppendLine("ровно одна из: no-fit — ни один шаблон не подходит; ambiguous — несколько сравнимы, выбор");
        sb.AppendLine("неочевиден; custom-route — маршрут требует правок за пределами снятия optional-этапов;");
        sb.AppendLine("low-confidence — однозначного решения по описанию нет.");
        sb.AppendLine();
        sb.AppendLine($"Название фичи: «{epic.Title}»");
        var description = epic.Description ?? "";
        if (description.Length > MaxDescriptionChars) description = description[..MaxDescriptionChars] + "…";
        if (description.Trim().Length > 0)
        {
            sb.AppendLine("Описание:");
            sb.AppendLine(description);
        }
        sb.AppendLine();
        sb.AppendLine("Шаблоны (id | название | описание | этапы id(роль, presence, после=[id предшественников]) в порядке маршрута):");
        foreach (var entry in catalog)
        {
            // After берётся из Normalize: у линейного шаблона это «предыдущий в списке», у графового —
            // явные рёбра. Модель видит ровно тот граф, который построит подтверждение маршрута (B4b).
            var stages = string.Join(", ", WorkflowGraph.Normalize(entry.Template.Stages)
                .Select(n => $"{n.Id}({n.Role}, {n.Presence}, после=[{string.Join(",", n.After)}])"));
            sb.AppendLine($"- {entry.Template.Id} | {entry.Template.Name} | {entry.Template.Description ?? ""} | {stages}");
        }
        return sb.ToString();
    }

    // Ключ этапа в промпте и в Skipped — его id (WorkflowStage.Id, разрез 2 §1.1); у линейных
    // шаблонов Id=null и ключ равен роли — те же токены, что ждёт ConfirmWorkflow/WorkflowGraph.
    private static string StageKey(WorkflowStage s) => string.IsNullOrWhiteSpace(s.Id) ? s.Role : s.Id!;

    // Разбор ответа и резание по белым спискам. Любой сбой — null (см. шапку класса).
    internal static WorkflowProposal? ParseAndCut(string raw, IReadOnlyList<WorkflowTemplateEntry> catalog)
    {
        var json = TaskAiService.ExtractJsonObject(raw);
        if (json is null) return null;

        string templateId;
        List<string> skipped;
        string? rationale;
        bool? saysNoHuman; // null — поле отсутствует или не bool (M2, см. правило ниже)
        string? doubtReason;
        Dictionary<string, string>? rawStageReasons = null; // S-RC: сырые причины до белого списка
        try
        {
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            templateId = root.TryGetProperty("templateId", out var t) && t.ValueKind == JsonValueKind.String
                ? t.GetString()?.Trim() ?? "" : "";
            skipped = root.TryGetProperty("skipped", out var s) && s.ValueKind == JsonValueKind.Array
                ? s.EnumerateArray()
                    .Where(e => e.ValueKind == JsonValueKind.String)
                    .Select(e => e.GetString()?.Trim() ?? "")
                    .Where(r => r.Length > 0)
                    .ToList()
                : [];
            rationale = root.TryGetProperty("rationale", out var r) && r.ValueKind == JsonValueKind.String
                ? r.GetString()?.Trim() : null;
            // M2: допустимы ровно JSON-true/false; строка, число, null или отсутствие поля —
            // то же самое, что «не доверено» (fail-closed ниже).
            saysNoHuman = root.TryGetProperty("needsHuman", out var nh)
                && nh.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? nh.ValueKind == JsonValueKind.False : null;
            // Белый список 3: причина сомнения — только из WorkflowDoubtReasons.All;
            // вне списка — null и на NeedsHuman не влияет.
            var rawDoubt = root.TryGetProperty("doubtReason", out var d) && d.ValueKind == JsonValueKind.String
                ? d.GetString()?.Trim() : null;
            doubtReason = rawDoubt is not null && WorkflowDoubtReasons.All.Contains(rawDoubt) ? rawDoubt : null;
            // S-RC: причины по optional-этапам (≤MaxStageReasonChars). Ключи режутся белым списком
            // ниже — только id optional-этапов выбранного шаблона; здесь отбрасываем не-строки и пустое.
            if (root.TryGetProperty("stageReasons", out var sr) && sr.ValueKind == JsonValueKind.Object)
            {
                rawStageReasons = new(StringComparer.Ordinal);
                foreach (var prop in sr.EnumerateObject())
                {
                    if (prop.Value.ValueKind != JsonValueKind.String) continue;
                    var key = prop.Name.Trim();
                    var value = prop.Value.GetString()?.Trim() ?? "";
                    if (key.Length == 0 || value.Length == 0) continue;
                    rawStageReasons[key] = value.Length > MaxStageReasonChars ? value[..MaxStageReasonChars] : value;
                }
            }
        }
        catch (JsonException) { return null; }

        // Белый список 1: шаблон из каталога вызова (тот же порядок id, что отдали модели)
        var entry = catalog.FirstOrDefault(e => e.Template.Id == templateId);
        if (entry is null) return null;

        // Предпочтение проектного варианта (задача 8c479ca1, доработка по ревью 375311f0): если
        // у проекта есть ЕДИНСТВЕННЫЙ помеченный PreferForNewFeatures форк выбранного глобального
        // шаблона (BasedOn → его id) — например, проектная копия с локальным ревью вместо
        // облачного, — берём форк. Пометка обязательна: без неё форк не подставляется, и другие
        // проекты с единственным форком ведут себя как раньше. Это техническая гарантия, а не
        // подсказка в промпте: подмена идёт здесь, после ответа модели и белых списков, и
        // снятия пересчитываются по этапам форка. Ручной выбор и глобальные пресеты не трогаются.
        entry = PreferProjectFork(entry, catalog);

        // Белый список 2: снять можно только этап с Presence=optional выбранного шаблона,
        // ключ этапа — его id (у линейных шаблонов id = роль, у графовых — свой slug)
        var optional = entry.Template.Stages
            .Where(s => s.Presence == WorkflowStagePresence.Optional)
            .Select(StageKey)
            .ToHashSet(StringComparer.Ordinal);
        var kept = skipped.Where(optional.Contains).Distinct(StringComparer.Ordinal).ToList();

        // Белый список причин (S-RC): только optional-этапы выбранного шаблона — тот же список,
        // что у Skipped. Причина для on-этапа или чужого id отбрасывается; все причины чужие —
        // поле не пишем (null: аддитивное поле не появляется в JSON, старые записи не меняются).
        var stageReasons = rawStageReasons is null ? null
            : rawStageReasons.Where(kv => optional.Contains(kv.Key))
                .ToDictionary(kv => kv.Key, kv => kv.Value, StringComparer.Ordinal);
        if (stageReasons is { Count: 0 }) stageReasons = null;

        // M2, fail-closed: NeedsHuman=false только если модель явно ответила false И причины
        // сомнения нет; поле отсутствует, не bool или пришла допустимая причина — человек нужен.
        var needsHuman = saysNoHuman != true || doubtReason is not null;

        return new WorkflowProposal
        {
            TemplateId = entry.Template.Id,
            // Область — та, где живёт шаблон: проектный отличается от глобального id проекта
            Scope = entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
            Skipped = kept,
            Rationale = string.IsNullOrWhiteSpace(rationale) ? null : rationale,
            NeedsHuman = needsHuman,
            DoubtReason = doubtReason,
            StageReasons = stageReasons,
        };
    }
}
