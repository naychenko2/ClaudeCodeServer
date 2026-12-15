using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Tasks;

// Чистые правила шаблона процесса фичи (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §1):
// ни хранилища, ни HTTP, ни состояния — тестируются unit-тестами без стенда.
// Вызывающая сторона (стор B1b, REST B1c) берёт список ошибок и отдаёт 400.
public static class WorkflowRules
{
    // Роли этапа: ключи TaskRoles без feature/rework/consult — шаблон не вводит новых видов
    // работ (разрез §0.3); rework берёт этап step, эпик и consult вне маршрута.
    // interview (разрез d605d245 §1.1) — осознанное расширение §0.3: новый вид работы,
    // этап «Бриф интервью»; задачу interview создаёт только сервер (P2-2).
    public static readonly IReadOnlyList<string> StageRoles =
        [TaskRoles.Cut, TaskRoles.Design, TaskRoles.Plan, TaskRoles.Step,
         TaskRoles.Review, TaskRoles.Qa, TaskRoles.Final, TaskRoles.Merge, TaskRoles.Interview];

    // Несъёмные роли (разрез §1): step — сама работа, merge — закрытие фичи, final — единственная
    // проверка решения целиком, а его скрытый пропуск — уже названный риск эпика.
    // final несъёмный ВРЕМЕННО — открытый вопрос 1 Андрею; его ответ правит эту строку,
    // а не логику валидатора.
    public static readonly IReadOnlyList<string> NonSkippable = [TaskRoles.Step, TaskRoles.Merge, TaskRoles.Final];

    // Роли, которых в маршруте не больше одного (разрез 2 §1.6): cut, final и merge — по одному
    // на фичу. Повторяться могут design, plan, step, review и qa — у каждого свой id.
    // interview (разрез d605d245 §1.1) — тоже не больше одного: интервью у фичи одно.
    public static readonly IReadOnlyList<string> SingleRoles =
        [TaskRoles.Cut, TaskRoles.Final, TaskRoles.Merge, TaskRoles.Interview];

    // Роли, которым допустимы атрибуты интерактивных этапов Show/Approval/Executor
    // (разрез d605d245 §2.1): у прочих ролей любое из трёх — ошибка валидации.
    public static readonly IReadOnlyList<string> GatesRoles =
        [TaskRoles.Interview, TaskRoles.Plan, TaskRoles.Design];

    // Роли, которым допустим флаг требований фичи RequireRequirements (шаг 2A фичи
    // «требования фичи и сходимость»): interview и cut — два этапа, где список R1…Rn
    // рождается (интервью предлагает, нарезка уточняет). Флаг не подменяет Presence/Approval
    // и обязательности для остальных фич не вводит: у прочих ролей любое значение — ошибка.
    public static readonly IReadOnlyList<string> RequirementsRoles =
        [TaskRoles.Interview, TaskRoles.Cut];

    // Лимит текста промпта этапа (разрез §1).
    public const int PromptLimit = 4000;

    // Лимит текста этапа «Оркестратору после доклада» (фича 446f75cc, разрез f7f0b82b §1):
    // жёсткий, проверяется в Validate ДО записи (стор — Save до Normalize/Commit). Рекомендованные
    // 300–500 знаков — подсказка фронта, не отказ; проверка на сервере обязательна.
    // Тот же лимит — у значения варианта по исходу (контракт v1 §1).
    public const int OnReportPromptLimit = 600;

    // ─── Ключи исходов доклада (продолжение фичи 446f75cc, контракт v1 §2) ───────────
    // Текст реакции этапа выбирается по исходу задачи. Таблица — единственный источник
    // ключей: WorkflowRules.Validate сверяет с ней до записи; доставка и предпросмотр
    // (контракт v1 §2–3, §5) обязаны выбирать исход и текст по той же таблице — второй
    // реализации ключей не заводим.
    public const string OutcomeDone = "done";                       // Сдан шаг
    public const string OutcomeReworkDone = "rework_done";          // Сдана доработка (доработку берёт этап step)
    public const string OutcomeSearch = "search";                   // Поиск завершён (review, NoVerdict=true)
    public const string OutcomeAccepted = "accepted";               // Принято
    public const string OutcomeAcceptedWithRemarks = "accepted_with_remarks"; // Принято с замечаниями
    public const string OutcomeReturned = "returned";               // Возвращено
    public const string OutcomeNoVerdict = "no_verdict";            // Закрыто без решения

    // Ключи вердикта: review не поиск, qa (включая qa-plan) и final.
    public static readonly IReadOnlyList<string> VerdictOutcomeKeys =
        [OutcomeAccepted, OutcomeAcceptedWithRemarks, OutcomeReturned, OutcomeNoVerdict];

    // Полный словарь ключей — отделяет «неизвестный ключ» от «ключ не для роли или режима».
    public static readonly IReadOnlyList<string> AllOutcomeKeys =
        [OutcomeDone, OutcomeReworkDone, OutcomeSearch, .. VerdictOutcomeKeys];

    // Допустимые ключи исходов этапа по роли и режиму поиска (контракт v1 §2):
    // step (все линии — линия на таблицу не влияет) — done, rework_done;
    // review с NoVerdict=true (этап поиска) — search;
    // review без поиска, qa, final — ключи вердикта;
    // cut, design, plan, interview, merge — ключей нет: непустой объект ошибка валидации.
    public static IReadOnlyList<string> ReportOutcomeKeys(string role, bool? noVerdict) => role switch
    {
        TaskRoles.Step => [OutcomeDone, OutcomeReworkDone],
        TaskRoles.Review => noVerdict == true ? [OutcomeSearch] : VerdictOutcomeKeys,
        TaskRoles.Qa or TaskRoles.Final => VerdictOutcomeKeys,
        _ => [],
    };

    // Лимит имени этапа (G7, решение контракта a5d0c76e): 1..40 после обрезки.
    public const int TitleLimit = 40;

    // Id этапа — slug (разрез 2 §1.1).
    private static readonly Regex StageIdPattern = new("^[a-z0-9-]{1,32}$", RegexOptions.Compiled);

    // Проверить шаблон целиком: пустой список — валиден. Собираем ВСЕ ошибки, не первую:
    // редактор шаблонов (C1) показывает картину за один проход, правка по одной ошибке
    // на сохранение здесь не в помощь. Тот же контракт — против null-входа: null-шаблон,
    // null-список этапов и null-элемент — ошибка в списке, а не исключение (R-B1a, п.2:
    // стор отдаёт список как 400, исключение уронило бы ручку 500-м).
    public static List<string> Validate(WorkflowTemplate? template)
    {
        var errors = new List<string>();
        if (template is null)
        {
            errors.Add("шаблон не задан.");
            return errors;
        }
        if (template.Stages is not { } stages)
        {
            errors.Add("шаблон: список этапов не задан.");
            return errors;
        }

        if (stages.Count > WorkflowGraph.MaxStages)
            errors.Add($"в шаблоне {stages.Count} этапов, предел — {WorkflowGraph.MaxStages}.");

        var nodes = WorkflowGraph.Normalize(stages);
        // Id этапов, уже встреченных выше по списку: After смотрит только в них (ацикличность
        // по построению). У пустой записи id пуст — он в наборе тоже, чтобы ссылка следующего
        // этапа по умолчанию не давала вторую ошибку к уже названной «пустая запись».
        var seenIds = new HashSet<string>(StringComparer.Ordinal);
        var singleRoleSeen = new HashSet<string>(StringComparer.Ordinal);
        var laneSeen = new HashSet<string>(StringComparer.Ordinal);

        for (var i = 0; i < stages.Count; i++)
        {
            // Метка в тексте ошибки — адресная (StageLabel, одно правило с фронтовым валидатором
            // редактора); у неизвестной роли — порядковый номер: именем этапа её не назвать.
            var labelUnknown = $"этап #{i + 1}";
            if (stages[i] is not { } stage)
            {
                errors.Add($"{labelUnknown}: пустая запись");
                seenIds.Add(nodes[i].Id);
                continue;
            }

            var node = nodes[i];
            var role = node.Role;
            // Presence и StallPolicy триммятся так же, как роль (R-B1a, п.3): строка из UI
            // с крающими пробелами — та же запись, а не «неизвестное значение».
            var presence = node.Presence;
            var stallPolicy = stage.StallPolicy?.Trim() ?? "";
            var known = StageRoles.Contains(role);
            var label = known ? StageLabel(node, nodes) : labelUnknown;

            if (!known)
            {
                errors.Add($"{label}: неизвестная роль этапа «{role}». Допустимы: {string.Join(", ", StageRoles)}.");
            }
            else if (SingleRoles.Contains(role) && !singleRoleSeen.Add(role))
            {
                errors.Add($"{label}: роль «{role}» одиночная — в маршруте она встречается дважды.");
            }

            // Id: slug и уникален. При неизвестной роли без явного id молчим — id совпал бы
            // с ролью, а ошибка про роль уже названа.
            if ((known || !string.IsNullOrWhiteSpace(stage.Id)) && !StageIdPattern.IsMatch(node.Id))
                errors.Add($"{label}: id этапа «{node.Id}» не slug [a-z0-9-]{{1,32}}.");
            var duplicateId = !seenIds.Add(node.Id);
            if (duplicateId)
                errors.Add($"{label}: id этапа «{node.Id}» встречается в маршруте дважды.");

            // After — только на этапы выше по списку: себя и вперёд нельзя. У дубля id «после»
            // не разбираем: ссылка по умолчанию указала бы на тот же id — шум поверх названной причины.
            foreach (var parent in duplicateId ? [] : node.After)
            {
                if (parent == node.Id)
                    errors.Add($"{label}: этап не может идти после самого себя.");
                else if (!seenIds.Contains(parent))
                    errors.Add($"{label}: «после» ссылается на «{parent}» — такого этапа выше по списку нет.");
            }

            // Линия — только у step, из белого списка, одна на этап.
            if (node.Lane is { } lane)
            {
                if (role != TaskRoles.Step)
                    errors.Add($"{label}: линия задаётся только у этапа step.");
                else if (!WorkflowGraph.Lanes.Contains(lane))
                    errors.Add($"{label}: неизвестная линия «{lane}». Допустимы: {string.Join(", ", WorkflowGraph.Lanes)}.");
                else if (!laneSeen.Add(lane))
                    errors.Add($"{label}: два этапа step с линией «{lane}».");
            }

            if (!WorkflowStagePresence.All.Contains(presence))
            {
                errors.Add($"{label}: неизвестное Presence «{presence}». Допустимы: {string.Join(", ", WorkflowStagePresence.All)}.");
            }
            else if (NonSkippable.Contains(role) &&
                     presence is WorkflowStagePresence.Off or WorkflowStagePresence.Optional)
            {
                // Несъёмную роль нельзя ни снять, ни сделать опциональной: пропуск должен
                // быть виден валидатору, а не исчезать тихо (риск эпика «скрытый пропуск финала»).
                errors.Add($"{label}: роль несъёмная, Presence «{presence}» запрещён.");
            }

            // Интервью (разрез d605d245 §1.1): не больше одного — держит SingleRoles выше;
            // стоит корнем или после корня и ДО cut/design/plan. Lane у interview не задаётся —
            // это уже держит общее правило «линия только у этапа step» выше по коду.
            if (role == TaskRoles.Interview)
            {
                foreach (var parent in node.After)
                {
                    var parentNode = nodes.FirstOrDefault(n => n.Id == parent);
                    if (parentNode is { } p && p.After.Count > 0)
                        errors.Add($"{label}: interview стоит не корнем и не после корня — перенесите этап выше.");
                }
                var firstResultIdx = nodes.FindIndex(n =>
                    n.Role is TaskRoles.Cut or TaskRoles.Design or TaskRoles.Plan);
                if (firstResultIdx >= 0 && i > firstResultIdx)
                    errors.Add($"{label}: interview должен стоять до cut/design/plan — перенесите этап выше.");
            }

            // Атрибуты интерактивных этапов (разрез d605d245 §2.1): Show/Approval/Executor
            // допустимы только у interview|plan|design; неизвестное значение Executor — ошибка
            // с адресной меткой этапа (400 на REST).
            if (!GatesRoles.Contains(role) &&
                (stage.Show is not null || stage.Approval is not null || stage.Executor is not null))
            {
                errors.Add($"{label}: Show/Approval/Executor задаются только у этапов interview|plan|design.");
            }
            if (stage.Approval == true && stage.Show == false)
                errors.Add($"{label}: Approval=true требует Show=true («Показать» включено автоматически).");
            if (stage.Executor is { } executor && !WorkflowStageExecutors.All.Contains(executor))
                errors.Add($"{label}: неизвестный Executor «{executor}». Допустимы: {string.Join(", ", WorkflowStageExecutors.All)}.");

            // Явный признак поиска (B1): только у review — ревью-пара «поиск → проверка» есть пара
            // РЕвью-этапов; NoVerdict на прочих ролях — ошибка разметки, молча отбрасывать нельзя
            // (тот же принцип, что у Show/Approval/Executor выше).
            if (stage.NoVerdict == true && role != TaskRoles.Review)
                errors.Add($"{label}: NoVerdict задаётся только у этапа review.");
            // Флаг требований фичи (шаг 2A): только interview|cut; у прочих ролей любое
            // значение (и true, и false) — ошибка: поле состава результата им не принадлежит.
            // Отказ валидации происходит ДО записи: стор зовёт Validate до лока и Commit.
            // Текст ошибки несёт и имя из UI, и назначение: только RequireRequirements
            // редактору пользователя ничего не говорит (поле называется «Требования»,
            // значение — «запросить список» R1…Rn в результате этапа).
            if (stage.RequireRequirements is not null && !RequirementsRoles.Contains(role))
                errors.Add($"{label}: флаг «Требования» (RequireRequirements — запросить список R1…Rn в результате этапа) задаётся только у этапов interview|cut.");

            // Кого звать — одно: специальность ИЛИ конкретная персона (разрез §1).
            // Specialty=None — «не задана», не выбор, с PersonaId не конфликтует.
            if (stage.Specialty is { } specialty && specialty != PersonaSpecialty.None &&
                !string.IsNullOrWhiteSpace(stage.PersonaId))
            {
                errors.Add($"{label}: Specialty и PersonaId взаимоисключающи: укажите что-то одно.");
            }

            if (stage.Prompt?.Length > PromptLimit)
            {
                errors.Add($"{label}: текст промпта этапа длиннее {PromptLimit} символов");
            }

            // «Оркестратору после доклада» (фича 446f75cc): допустим у всех ролей КРОМЕ merge —
            // мерж закрывает фичу действием человека, адресата реакции у него нет. Длина — тем же
            // жёстким лимитом, что у Prompt: проверка на сервере обязательна (разрез f7f0b82b §1).
            if (!string.IsNullOrWhiteSpace(stage.OnReportPrompt))
            {
                if (role == TaskRoles.Merge)
                    errors.Add($"{label}: текст «Оркестратору после доклада» не допустим у роли merge.");
                // Длина — после Trim: Normalize обрезает края перед записью (WorkflowTemplateStore),
                // фронт считает так же. По сырой строке 600 знаков + краевой пробел давали бы 400
                // при том, что UI говорит «можно сохранить» (вердикт Ники 7e46dc67).
                if (stage.OnReportPrompt.Trim().Length > OnReportPromptLimit)
                    errors.Add($"{label}: текст «Оркестратору после доклада» длиннее {OnReportPromptLimit} символов");
            }

            // Варианты по исходам доклада (продолжение фичи 446f75cc, контракт v1 §1–2, §4):
            // ключи — по таблице роли и режима (ReportOutcomeKeys); роли без исходов (cut,
            // design, plan, interview, merge) с непустым объектом — ошибка, ключа у них нет.
            // Длина текста на ключ — тот же жёсткий лимит, что у общего текста, после Trim
            // (Normalize обрезает края перед записью). Значение не-строка — ошибка разбора
            // тела ([ApiController], 400); null-значение и пробельные записи убирает
            // нормализация стора, валидатор их не отклоняет.
            if (stage.OnReportPromptsByOutcome is { Count: > 0 } outcomePrompts)
            {
                var allowedOutcomes = ReportOutcomeKeys(role, stage.NoVerdict == true);
                foreach (var (key, value) in outcomePrompts)
                {
                    if (!AllOutcomeKeys.Contains(key))
                        errors.Add($"{label}: неизвестный ключ исхода «{key}».");
                    else if (!allowedOutcomes.Contains(key))
                        errors.Add(allowedOutcomes.Count == 0
                            ? $"{label}: у роли «{role}» исходов нет — варианты по исходам не принимаются (ключ «{key}»)."
                            : $"{label}: ключ исхода «{key}» не допустим для роли «{role}» — допустимы: {string.Join(", ", allowedOutcomes)}.");
                    if (value?.Trim().Length > OnReportPromptLimit)
                        errors.Add($"{label}: текст исхода «{key}» длиннее {OnReportPromptLimit} символов");
                }
            }

            // Имя этапа (G7): длина проверяется по каждому; требования группы (обязательность
            // и различность) по одному этапу ответить нельзя — ValidateTitleGroups.
            if (stage.Title?.Trim() is { Length: > TitleLimit })
            {
                errors.Add($"{label}: имя этапа длиннее {TitleLimit} символов");
            }

            // Ячейки матрицы — той же проверкой, что ячейки специальности (разрез §3:
            // «ячейку этапа валидировать как ячейку специальности»), не копией: общий
            // метод живёт в спине ModelCellRules (Core) — Tasks не зависит от Llm (R-B1a, п.1).
            foreach (var cell in new[] { stage.TierStrong, stage.TierMedium, stage.TierWeak })
                if (ModelCellRules.ValidateModelCell(cell, label) is { } cellError)
                    errors.Add(cellError);

            // Ячейки усилия — по шкале ModelCellRules.EffortScale (та же проверка, что у
            // ячеек усилия специальности/персоны): текст ошибки — с адресной меткой этапа.
            foreach (var cell in new[] { stage.EffortStrong, stage.EffortMedium, stage.EffortWeak })
                if (ModelCellRules.ValidateEffortCell(cell) is { } effortError)
                    errors.Add($"{label}: {effortError}");

            if (!string.IsNullOrWhiteSpace(stallPolicy) && !WorkflowStallPolicies.All.Contains(stallPolicy))
            {
                errors.Add($"{label}: неизвестная политика простоя «{stallPolicy}». Допустимы: {string.Join(", ", WorkflowStallPolicies.All)}.");
            }
        }

        // Графовые и именные правила идут только по структурно целым данным: на дубле id,
        // неизвестной роли или пустой записи «висящие ветки», Resolve и группы имён дали бы шум
        // поверх уже названной причины. Порядок: сначала граф (он не читает имена), затем имена
        // — обе группы ошибок доезжают до редактора за один проход.
        if (errors.Count == 0)
        {
            ValidateGraph(nodes, errors);
            ValidateTitleGroups(nodes, errors);
        }

        return errors;
    }

    // Адресная метка этапа в тексте ошибки (одно правило с фронтовым валидатором, R-Ф-2.39):
    // Title, если он задан; иначе роль; если роль встречается в маршруте (nodes) больше одного
    // раза и Title нет — «роль (id)», например «этап «qa» (qa-b)». Привязка ошибки к строке
    // идёт по этой же метке.
    private static string StageLabel(WorkflowGraph.Node node, IReadOnlyList<WorkflowGraph.Node> nodes)
    {
        // Закрывающая кавычка в Title удваивается («a»b» → «a»»b»): метка разбирается однозначно,
        // тот же приём — во фронтовом stageLabel.
        if (!string.IsNullOrWhiteSpace(node.Title)) return $"этап «{node.Title.Replace("»", "»»")}»";
        var repeated = nodes.Count(n => n.Role == node.Role) > 1;
        return repeated ? $"этап «{node.Role}» ({node.Id})" : $"этап «{node.Role}»";
    }

    // Имена этапов одной роли и линии (G7, решение контракта a5d0c76e по возврату R-C3a):
    // этапы с общей парой (Role, Lane) граф показывает одинаково подписанными узлами
    // (qa-plan и qa — две неотличимые «Проверки»). У таких этапов Title обязателен у каждого
    // и различен в группе без учёта регистра; вне группы Title необязателен. «У каждого» —
    // бэк не знает фронтовой таблицы имён ролей и не может проверить, что Title не совпадёт
    // с подписью по умолчанию (a5d0c76e). Группа строится по нормализованным Role/Lane:
    // линия есть только у step, поэтому группы других ролей — по одной роли.
    private static void ValidateTitleGroups(List<WorkflowGraph.Node> nodes, List<string> errors)
    {
        var groups = new Dictionary<string, List<WorkflowGraph.Node>>(StringComparer.Ordinal);
        foreach (var node in nodes)
        {
            // Роль вне белого списка уже названа ошибкой в основном проходе — группу по ней
            // не собираем.
            if (!StageRoles.Contains(node.Role)) continue;
            var key = node.Role + " " + (node.Lane ?? "");
            if (!groups.TryGetValue(key, out var members)) groups[key] = [node];
            else members.Add(node);
        }

        foreach (var members in groups.Values)
        {
            if (members.Count < 2) continue;
            var taken = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var member in members)
            {
                var label = StageLabel(member, nodes);
                if (member.Title is null)
                {
                    errors.Add($"{label}: этап делит роль и линию с другим этапом — имя (Title) обязательно.");
                }
                else if (!taken.Add(member.Title))
                {
                    errors.Add($"{label}: имя «{member.Title}» повторяет имя другого этапа той же роли и линии.");
                }
            }
        }
    }

    // Нет висящих веток: каждый этап, кроме последнего, стоит в «после» кого-то из более поздних,
    // то есть все ветки сходятся в один сток. Затем та же проверка для маршрута после Resolve при
    // любом наборе снятых optional (до 2^16 вариантов — потолок этапов): иначе снятие необязательного
    // этапа оставляло бы ветку без стока уже в подтверждённом маршруте.
    private static void ValidateGraph(List<WorkflowGraph.Node> nodes, List<string> errors)
    {
        // Сам шаблон целиком, ничего не снимая (в том числе off-этапы).
        var full = WorkflowGraph.Resolve(
            nodes.Select(n => n with { Presence = WorkflowStagePresence.On }).ToList(), []);
        var nodeById = nodes.GroupBy(n => n.Id, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.First(), StringComparer.Ordinal);
        // Этапы в тексте ошибки — той же адресной меткой (id, которого нет в шаблоне, остаётся как есть).
        string Name(string id) => nodeById.TryGetValue(id, out var n) ? StageLabel(n, nodes) : id;
        foreach (var id in WorkflowGraph.DanglingIds(full))
            errors.Add($"{Name(id)}: на него никто не ссылается — ветка не сходится в общий сток.");
        if (errors.Count > 0 || nodes.Count > WorkflowGraph.MaxStages) return;

        var optional = nodes.Where(n => n.Presence == WorkflowStagePresence.Optional).Select(n => n.Id).ToList();
        for (var mask = 0; mask < 1 << optional.Count; mask++)
        {
            var skipped = new HashSet<string>(
                optional.Where((_, bit) => (mask >> bit & 1) == 1), StringComparer.Ordinal);
            var dangling = WorkflowGraph.DanglingIds(WorkflowGraph.Resolve(nodes, skipped));
            if (dangling.Count == 0) continue;
            errors.Add(skipped.Count == 0
                ? $"после снятия этапов off ветка не сходится в сток: висят {string.Join(", ", dangling.Select(Name))}."
                : $"при снятии необязательных этапов {string.Join(", ", skipped.Select(Name))} ветка не сходится в сток: висят {string.Join(", ", dangling.Select(Name))}.");
            return;
        }
    }

    // Порог молчания этапа (И3 «таймаут нельзя обойти»): null/0/отрицательное — не «бесконечно»,
    // а дефолт конфига (Tasks:ExecutorStaleMinutes, его берёт вызывающая сторона); 1..4 — ниже
    // пола, поднимаем до 5; больше 240 — клампим. Валидатор на диапазон не ругается:
    // кламп — часть контракта, а не ошибка.
    public static int? NormalizeStall(int? minutes) =>
        minutes is null or <= 0 ? null
        : minutes < 5 ? 5
        : minutes > 240 ? 240
        : minutes;
}
