using System.Security.Cryptography;
using System.Text;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Чистые правила агентской смены маршрута (разрез 6fa30f10 §1, §4, M2): ни хранилища, ни
// состояния — тестируются unit-тестами без стенда. Запреты п. 4 НЕ применяются к человеческому
// confirm и к выдаче на свой прежний маршрут: что не трогаем — см. разрез §6.
public static class WorkflowChangeRules
{
    // Потолок журнала смен на эпике (TaskItem.WorkflowHistory): хвост отбрасывается при записи.
    public const int MaxHistoryEntries = 10;

    // ─── Отпечаток маршрута (разрез §1) ─────────────────────────────────────────────
    // SHA-256 канонической сериализации маршрута: TemplateId, Scope, ConfirmedVersion,
    // Stages(Id, Role, Lane, After, Show, Approval, Executor), Skipped, Gates. Считает только
    // эта функция — по ней мандат привязан к маршруту (BaseFingerprint) и сверяется CAS
    // (WorkflowChangeContext.ExpectedFingerprint). Формат length-prefixed: склейка полей
    // без разделителей неоднозначна («ab|c» против «a|bc»), длина снимает соблазн.
    // Gates сортируются по ключу (Ordinal) — порядок словаря в JSON не должен менять отпечаток.
    public static string Fingerprint(FeatureWorkflow route)
    {
        var sb = new StringBuilder();
        Append(sb, route.TemplateId);
        Append(sb, route.Scope);
        Append(sb, route.ConfirmedVersion.ToString(System.Globalization.CultureInfo.InvariantCulture));
        foreach (var s in route.Stages)
        {
            Append(sb, s.Id);
            Append(sb, s.Role);
            Append(sb, s.Lane);
            foreach (var after in s.After) Append(sb, after);
            Append(sb, s.Show?.ToString());
            Append(sb, s.Approval?.ToString());
            Append(sb, s.Executor);
        }
        foreach (var skipped in route.Skipped) Append(sb, skipped);
        if (route.Gates is not null)
            foreach (var id in route.Gates.Keys.OrderBy(k => k, StringComparer.Ordinal))
            {
                Append(sb, id);
                Append(sb, route.Gates[id].Show?.ToString());
                Append(sb, route.Gates[id].Approval?.ToString());
            }
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()))).ToLowerInvariant();
    }

    private static void Append(StringBuilder sb, string? value) =>
        sb.Append(value is null ? "-" : value.Length.ToString(System.Globalization.CultureInfo.InvariantCulture))
          .Append(':').Append(value).Append(';');

    // ─── Жёсткие запреты агентской смены (разрез §4, fail-closed) ──────────────────
    // Пустой список — правила пройдены. Список ошибок целиком (образец — WorkflowRules.Validate):
    // вызывающий показывает картину за один проход. Проверки:
    //  1. final/merge: если они были в текущем маршруте — в цели должен быть ровно по одному
    //     (закрывает дыру 1: шаблон без final молча убирал финал при смене шаблона);
    //  2. гейты не снижаются: для каждой роли из GatesRoles max(Approval) и max(Show) цели
    //     (через StageGates.For, staff=false) ≥ текущих; этап с явным Approval=true нельзя
    //     снять или потерять; Executor общего этапа не меняется;
    //  3. interview не добавляется (интервью посреди фичи бессмысленно);
    //  4. миграция задач: каждый StageId, на который ссылается задача фичи (живая или закрытая,
    //     сироты слепков исключены — StageId пуст у слепков до графа), существует в цели с той
    //     же ролью; этап, у которого уже есть задачи, снять нельзя.
    // Снятие только Presence=optional здесь НЕ проверяется: цель строится WorkflowRouteBuilder
    // (Build), который отклоняет снятие не-skip-able этапа ещё до Check.
    public static List<string> Check(FeatureWorkflow current, FeatureWorkflow target,
        IReadOnlyList<TaskItem> featureTasks)
    {
        var errors = new List<string>();

        // 1. final/merge: были — значит должны остаться по одному.
        foreach (var role in new[] { TaskRoles.Final, TaskRoles.Merge })
        {
            var had = current.Stages.Any(s => s.Role == role);
            var count = target.Stages.Count(s => s.Role == role);
            if (had && count != 1)
            {
                var detail = count == 0 ? "в целевом маршруте её нет" : $"в целевом она встречается {count} раз(а)";
                errors.Add($"роль «{role}» была в текущем маршруте — в целевом её должно быть ровно один: {detail}.");
            }
        }

        // 2. Гейты не снижаются. StageGates.For — единственный резолвер дефолтов (staff=false:
        //    привязки к штабу здесь нет, и у пресетов Approval/Show явные — дефолт не срабатывает).
        foreach (var role in WorkflowRules.GatesRoles)
        {
            // Роль есть только в текущем маршруте — иначе снижать нечего (Max по пустому —
            // исключение; пустая цель при непустом текущем даёт targetMax=0, и это отказ).
            var currentStages = current.Stages.Where(s => s.Role == role).ToList();
            if (currentStages.Count == 0) continue;
            var currentMaxApproval = currentStages.Max(g =>
                StageGates.For(current, g.Id, false)?.Approval == true ? 1 : 0);
            var currentMaxShow = currentStages.Max(g =>
                StageGates.For(current, g.Id, false)?.Show != false ? 1 : 0);
            var targetStages = target.Stages.Where(s => s.Role == role).ToList();
            var targetMaxApproval = targetStages.Count == 0 ? 0 : targetStages.Max(g =>
                StageGates.For(target, g.Id, false)?.Approval == true ? 1 : 0);
            var targetMaxShow = targetStages.Count == 0 ? 0 : targetStages.Max(g =>
                StageGates.For(target, g.Id, false)?.Show != false ? 1 : 0);
            if (targetMaxApproval < currentMaxApproval)
                errors.Add($"роль «{role}»: согласование (Approval) нельзя снизить — в текущем маршруте "
                    + $"максимум {currentMaxApproval}, в целевом {targetMaxApproval}.");
            if (targetMaxShow < currentMaxShow)
                errors.Add($"роль «{role}»: показ (Show) нельзя снизить — в текущем маршруте "
                    + $"максимум {currentMaxShow}, в целевом {targetMaxShow}.");
        }
        // Этап с ЯВНЫМ Approval=true нельзя снять или потерять (даже если по роли max не просел).
        foreach (var s in current.Stages.Where(StageGates.IsApprovalExplicit))
            if (!target.Stages.Any(t => t.Id == s.Id))
                errors.Add($"этап «{s.Id}» с явным согласованием (Approval=true) снять или потерять нельзя.");
        // Executor общего этапа не меняется (сравнение через тот же резолвер: дефолты неотличимы).
        foreach (var s in current.Stages)
        {
            var same = target.Stages.FirstOrDefault(t => t.Id == s.Id);
            if (same is null) continue;
            var currentExecutor = StageGates.For(current, s.Id, false)?.Executor;
            var targetExecutor = StageGates.For(target, same.Id, false)?.Executor;
            if (currentExecutor != targetExecutor)
                errors.Add($"этап «{s.Id}»: Executor не меняется (было «{currentExecutor}», стало «{targetExecutor}»).");
        }

        // 3. interview не добавляется.
        if (!current.Stages.Any(s => s.Role == TaskRoles.Interview)
            && target.Stages.Any(s => s.Role == TaskRoles.Interview))
            errors.Add("этап «interview» не добавляется: интервью посреди фичи не проводится.");

        // 4. Миграция задач: этап, у которого уже есть задачи, снять нельзя; роль этапа — та же.
        foreach (var task in featureTasks)
        {
            var stageId = task.Stage?.StageId;
            if (string.IsNullOrEmpty(stageId)) continue; // сироты слепков (до графа) исключены
            var targetStage = target.Stages.FirstOrDefault(t => t.Id == stageId);
            if (targetStage is null)
                errors.Add($"этап «{stageId}» снять нельзя: на нём уже есть задача «{task.Title}».");
            else if (!string.Equals(targetStage.Role, task.Stage!.Role, StringComparison.Ordinal))
                errors.Add($"этап «{stageId}»: у задачи «{task.Title}» роль «{task.Stage.Role}», "
                    + $"в целевом маршруте на этом этапе роль «{targetStage.Role}» — роль этапа не меняется.");
        }

        return errors;
    }

    // ─── Покрытие запроса мандатом (разрез §1, §3 п.5) ─────────────────────────────
    // Мандат покрывает применение, если: он задан и активен, не истёк (now > ExpiresAt —
    // производный expired), отпечаток текущего маршрута равен BaseFingerprint (человек
    // переподтвердил маршрут — мандат погас), цель совпадает с TargetTemplateId (или с текущим
    // шаблоном, когда TargetTemplateId=null), пропуски цели — подмножество AllowedSkips ∪
    // текущих пропусков, а при RequestFingerprint — отпечаток цели ровно совпадает с ним
    // («применить можно ровно её»). Делегированный ход не применяет ничего: исполнитель шага
    // может только подать заявку.
    public static bool Covers(FeatureWorkflowMandate? mandate, FeatureWorkflow current,
        FeatureWorkflow target, bool delegated, DateTime now)
    {
        if (mandate is null || delegated) return false;
        if (mandate.State != FeatureWorkflowMandateStates.Active) return false;
        if (now > mandate.ExpiresAt) return false;
        if (!string.Equals(mandate.BaseFingerprint, Fingerprint(current), StringComparison.Ordinal)) return false;

        var sameTarget = mandate.TargetTemplateId is null
            ? string.Equals(current.TemplateId, target.TemplateId, StringComparison.Ordinal)
            : string.Equals(mandate.TargetTemplateId, target.TemplateId, StringComparison.Ordinal);
        if (!sameTarget) return false;

        if (mandate.RequestFingerprint is { } requested &&
            !string.Equals(requested, Fingerprint(target), StringComparison.Ordinal))
            return false;

        var allowed = mandate.AllowedSkips.ToHashSet(StringComparer.Ordinal);
        var currentSkipped = current.Skipped.ToHashSet(StringComparer.Ordinal);
        return target.Skipped.All(s => allowed.Contains(s) || currentSkipped.Contains(s));
    }
}