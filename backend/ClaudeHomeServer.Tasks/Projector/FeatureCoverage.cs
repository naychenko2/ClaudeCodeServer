using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks.Projector;

// Покрытие требованиями фичи (разрез «требования фичи и сходимость» §2.3, шаг 3A): чистая
// функция без стора и запросов — требования эпика (Acceptance, R1…Rn) минус объединение
// Covers критериев. Показ — предупреждение на странице фичи и на карточке плана до
// «Запустить» (экран — шаг 3F); условия Run покрытием НЕ гейтятся (разрез §2.3:
// «блокировка — нет в v1, только предупреждение»).
//
// Два входа — два источника шагов («шаги до запуска могут ещё не быть»):
//   • Of     — шаги трекера (role step/rework): покрытие после создания задач;
//   • OfPlan — под-задачи опубликованной версии плана (TeamImplementSubtask.Acceptance,
//     связи шага 2B): карточка считается до создания задач.
// Контракт у обоих один: null, если у эпика НЕТ требований (расчёт пропущен, поля нет —
// «без R поля нет»); [] — полное покрытие. Порядок результата — по эпику (порядок
// Acceptance эпика), не по шагам.
public static class FeatureCoverage
{
    // Покрытие по шагам трекера: id требований эпика, которые не закрыт НИ ОДИН шаг
    // (объединение Covers критериев). R закрывают только шаги (step/rework) ЭТОЙ фичи:
    // автокритерии финала (Covers=[свой id] — копия требования эпика), ревью и задачи
    // чужой фичи в трассировку не входят (c1: «автокритерии final, чужая фича и ревью
    // не закрывают R»). Пустой/белый id в Covers игнорируется.
    public static List<string>? Of(TaskItem epic, IEnumerable<TaskItem> steps)
    {
        ArgumentNullException.ThrowIfNull(epic);
        ArgumentNullException.ThrowIfNull(steps);
        // Без требований расчёт пропускается: поля нет (контракт 3A).
        if (epic.Acceptance.Count == 0) return null;

        var covered = new HashSet<string>(StringComparer.Ordinal);
        foreach (var t in steps)
        {
            // Чужая фича (FeatureId ≠ эпика) и роли вне step/rework — не трассировка.
            if (t.Role is not (TaskRoles.Step or TaskRoles.Rework)) continue;
            if (t.FeatureId != epic.Id) continue;
            foreach (var c in t.Acceptance) AddCovers(covered, c.Covers);
        }
        return Uncovered(epic, covered);
    }

    // Покрытие по карточке плана (опубликованная версия до создания задач): объединение
    // ссылок под-задач (TeamImplementSubtask.Acceptance — связи шага 2B). Контракт
    // (null без R, [] при полном покрытии) и порядок (по эпику) — те же, что у Of.
    public static List<string>? OfPlan(TaskItem epic, IEnumerable<TeamImplementSubtask> subtasks)
    {
        ArgumentNullException.ThrowIfNull(epic);
        ArgumentNullException.ThrowIfNull(subtasks);
        if (epic.Acceptance.Count == 0) return null;

        var covered = new HashSet<string>(StringComparer.Ordinal);
        foreach (var s in subtasks) AddCovers(covered, s.Acceptance);
        return Uncovered(epic, covered);
    }

    // Ссылки одного списка Covers в множество покрытых (пустые/белые — мимо).
    private static void AddCovers(HashSet<string> covered, List<string>? covers)
    {
        if (covers is null) return;
        foreach (var id in covers)
            if (!string.IsNullOrWhiteSpace(id)) covered.Add(id);
    }

    // Порядок — по эпику: id требований в порядке Acceptance эпика (не порядок шагов/
    // под-задач). Ссылка на неизвестный requirement эпика покрытие не портит: в результат
    // она не выходит (итерация идёт по Acceptance эпика). Пустые/белые id отсекаются
    // (то же правило, что у Covers — AddCovers): критерий с пустым Id не даст пустую
    // строку в uncoveredRequirementIds (минор R-3A).
    private static List<string> Uncovered(TaskItem epic, HashSet<string> covered) =>
        epic.Acceptance.Select(c => c.Id)
            .Where(r => !string.IsNullOrWhiteSpace(r) && !covered.Contains(r)).ToList();
}
