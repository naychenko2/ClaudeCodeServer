using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Чистые правила критериев приёмки и свидетельств (образец — DefectRules): без хранилища и HTTP.
// Единственное место проверки «каждый критерий закрыт свидетельством»: вызывает только
// TaskManager на переходе в Done, тулсет и контроллер текст отказа получают из исключения.
public static class AcceptanceRules
{
    // Приводит список критериев к хранимому виду: обрезает текст, пустой текст — отказ,
    // пустой Id получает «c{n}» (первый свободный), повтор Id — отказ. Covers приводятся
    // той же NormalizeCovers (трим, отсечение пустых, дедупликация с сохранением порядка);
    // сверка самих ссылок с эпиком — забота TaskManager (он знает эпик).
    public static List<AcceptanceCriterion> Normalize(IEnumerable<AcceptanceCriterion>? criteria)
    {
        var result = new List<AcceptanceCriterion>();
        if (criteria is null) return result;
        var list = criteria.ToList();
        var taken = list.Select(c => c.Id?.Trim()).Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);
        var next = 1;
        foreach (var c in list)
        {
            var text = c.Text?.Trim() ?? "";
            if (text.Length == 0)
                throw new InvalidOperationException("Критерий приёмки без текста: заполните text.");
            var id = c.Id?.Trim() ?? "";
            if (id.Length == 0)
            {
                while (taken.Contains($"c{next}")) next++;
                id = $"c{next}";
                taken.Add(id);
            }
            if (result.Any(r => r.Id == id))
                throw new InvalidOperationException($"Повтор id критерия приёмки: «{id}».");
            result.Add(new AcceptanceCriterion(id, text, NormalizeCovers(c.Covers)));
        }
        return result;
    }

    // Нормализация ссылок covers: трим, отсечение пустых, дедупликация с сохранением порядка
    // первого вхождения. Пустой список (= все ссылки пустые) — null: критерий без трассировки.
    private static List<string>? NormalizeCovers(List<string>? covers)
    {
        if (covers is null) return null;
        var cleaned = covers.Select(x => x?.Trim() ?? "")
            .Where(x => x.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToList();
        return cleaned.Count == 0 ? null : cleaned;
    }

    // R-копия одного требования: тот же id, тот же текст, Covers=[свой id]. ЕДИНСТВЕННЫЙ источник
    // выражения «копия R»: AssembleFinal (автокритерии финала), TaskManager.SyncOpenFinalRequirements
    // (синхронизация открытых финалов) и сверка снимка в FeatureProjector.FinalStaleRequirements
    // (устаревание финала, фича «История решений» шаг 1) — второй копии формулы здесь быть не должно.
    public static AcceptanceCriterion EpicProjection(AcceptanceCriterion r) => new(r.Id, r.Text, [r.Id]);

    // R-копии списка требований (в порядке списка): формула — та же, что у одиночной версии.
    public static List<AcceptanceCriterion> EpicProjection(IReadOnlyList<AcceptanceCriterion> epicCriteria) =>
        epicCriteria.Select(EpicProjection).ToList();

    // Автокритерии финала (разрез §1): критерии финала = копия требований эпика (id совпадают,
    // Covers=[свой id]) + ручной список, который ДОПОЛНЯЕТ, а не заменяет. Ручные критерии
    // с id требований эпика отбрасываются: R-набор — проекция эпика, его текст и свидетельство
    // живут в эпике (подмена R-копии здесь не меняет требование). Повторный id ручного
    // критерия с R отсевается отсечением; остальные повторы отбракует Normalize.
    public static List<AcceptanceCriterion> AssembleFinal(
        IReadOnlyList<AcceptanceCriterion> epicCriteria, IReadOnlyList<AcceptanceCriterion>? manual)
    {
        var auto = EpicProjection(epicCriteria);
        var rest = (manual ?? []).Where(c => !IsEpicCopy(c)
            && !epicCriteria.Any(r => r.Id == (c.Id?.Trim() ?? ""))).ToList();
        return Normalize([.. auto, .. rest]);
    }

    // Делегат признака «Covers содержит свой Id»: единственный источник признака — модель
    // (AcceptanceCriterion.IsEpicCopy, спина; root-сервисы читают его без ссылки на эту
    // вертикаль, дефект 8fab024d), здесь он только чтобы вызовы внутри Tasks не менялись.
    // Признак ставят два места, оба с Covers=[свой id]: AssembleFinal — автокопия требования
    // эпика у финала (id совпадают); TeamWaveService — критерий шага штаба (id = id
    // требования, Covers=[r], раздача волны). Маркер переживает удаление R из эпика:
    // устаревшая копия узнаётся и после того, как id пропал из списка требований.
    public static bool IsEpicCopy(AcceptanceCriterion c) => c.IsEpicCopy;

    // Отсечение R-копий финала из входящего/хранящегося списка: и текущие (id ∈ требования
    // эпика — клиент переслал эхо), и устаревшие (маркер IsEpicCopy). Остаток — ручная
    // часть: её постановщик и человек меняют свободно, исполнитель — нет (см. SameCriteria).
    public static List<AcceptanceCriterion> StripEpicCopies(
        List<AcceptanceCriterion> incoming, IReadOnlyList<AcceptanceCriterion> epicCriteria)
    {
        var rIds = epicCriteria.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        return incoming.Where(c => !rIds.Contains(c.Id) && !IsEpicCopy(c)).ToList();
    }

    // Чистка висящих Covers при правке требований эпика (доработка 87442d59, вердикт R-1):
    // ссылка на исчезнувшее требование снимается, критерий остаётся (покрытие просто снято),
    // ссылки на существующие R не трогаются. Возвращает ТОТ ЖЕ список, если чистить нечего:
    // вызывающий по ссылочному равенству решает, двигать ли UpdatedAt. Валидатор при этом
    // не ослабляется: новая висячая ссылка во входящем Update по-прежнему отклоняется
    // (TaskManager.ValidateCovers) — чистка относится только к ХРАНИМОМУ списку.
    public static List<AcceptanceCriterion> StripDanglingCovers(
        List<AcceptanceCriterion> criteria, IReadOnlyList<AcceptanceCriterion> epicCriteria)
    {
        var known = epicCriteria.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        var changed = false;
        var result = new List<AcceptanceCriterion>(criteria.Count);
        foreach (var c in criteria)
        {
            if (c.Covers is null || c.Covers.All(r => known.Contains(r)))
            {
                result.Add(c);
                continue;
            }
            changed = true;
            var cleaned = c.Covers.Where(r => known.Contains(r)).ToList();
            result.Add(new AcceptanceCriterion(c.Id, c.Text, cleaned.Count == 0 ? null : cleaned));
        }
        return changed ? result : criteria;
    }

    // Добавляет свидетельства к существующим: по одному на критерий, повторное свидетельство
    // по тому же критерию заменяет прежнее. Ссылка на неизвестный критерий и пустые how/result — отказ.
    public static List<AcceptanceEvidence> MergeEvidence(
        IReadOnlyList<AcceptanceEvidence> existing,
        IEnumerable<AcceptanceEvidence> incoming,
        IReadOnlyList<AcceptanceCriterion> criteria)
    {
        var merged = existing.ToList();
        foreach (var e in incoming)
        {
            var criterionId = e.CriterionId?.Trim() ?? "";
            if (criteria.All(c => c.Id != criterionId))
                throw new InvalidOperationException(
                    $"Свидетельство ссылается на неизвестный критерий «{criterionId}».");
            if (string.IsNullOrWhiteSpace(e.How) || string.IsNullOrWhiteSpace(e.Result))
                throw new InvalidOperationException(
                    $"Свидетельство по критерию «{criterionId}» без how/result: укажите, чем проверено и что получилось.");
            merged.RemoveAll(x => x.CriterionId == criterionId);
            merged.Add(new AcceptanceEvidence(criterionId, e.How.Trim(), e.Result.Trim()));
        }
        return merged;
    }

    // Смена текста критерия при том же Id отбрасывает его свидетельство (fail-closed, как удаление
    // критерия): старое свидетельство не может закрыть новый смысл. Осиротевшие здесь не трогаем.
    public static List<AcceptanceEvidence> DropStaleEvidence(
        IReadOnlyList<AcceptanceEvidence> evidence,
        IReadOnlyList<AcceptanceCriterion> before,
        IReadOnlyList<AcceptanceCriterion> after) =>
        evidence.Where(e =>
        {
            var was = before.FirstOrDefault(c => c.Id == e.CriterionId);
            var now = after.FirstOrDefault(c => c.Id == e.CriterionId);
            return was is null || now is null || was.Text == now.Text;
        }).ToList();

    // Гейт закрытия: у задачи с непустым Acceptance на каждый критерий нужно свидетельство.
    // Без Acceptance — no-op (старые задачи закрываются как раньше).
    public static void EnsureClosable(
        IReadOnlyList<AcceptanceCriterion> criteria, IReadOnlyList<AcceptanceEvidence> evidence)
    {
        if (criteria.Count == 0) return;
        var open = criteria
            .Where(c => !evidence.Any(e => e.CriterionId == c.Id
                && !string.IsNullOrWhiteSpace(e.How) && !string.IsNullOrWhiteSpace(e.Result)))
            .ToList();
        if (open.Count == 0) return;
        var list = string.Join("; ", open.Select(c => $"{c.Id}: {c.Text}"));
        throw new InvalidOperationException(
            $"Задачу нельзя закрывать: нет свидетельств по критериям приёмки ({open.Count} из {criteria.Count}) — " +
            $"{list}. Передайте evidence: [{{criterionId, how, result}}] по каждому.");
    }

    // Исполнитель не меняет критерии: совпадающий список допустим (клиенты шлют поля целиком).
    // Сравнение по множеству троек (Id, Text, Covers), порядок не важен: иное порядок давал бы
    // ложный отказ. Covers — КАК МНОЖЕСТВА СТРОК: нормализация допускает разделитель внутри
    // id (только трим), поэтому склейка списка с фиксированным разделителем объявляла РАЗНЫЕ
    // множества равными — ссылка с разделителем внутри id и две отдельные ссылки склеивались
    // в одну строку (доработка, ревью c7fe451e; разрез §1, инвариант И1: подмена ссылок
    // исполнителем должна быть видна). Структурное сравнение по-прежнему игнорирует
    // порядок и дубли.
    public static bool SameCriteria(IReadOnlyList<AcceptanceCriterion> a, IReadOnlyList<AcceptanceCriterion> b)
    {
        if (a.Count != b.Count) return false;
        // Точное сопоставление без переиспользования: каждый элемент `a` сопоставляется с
        // уникальным элементом `b`; совпадение — эквивалентность, поэтому жадное выборочное
        // сопоставление эквивалентно сравнению мультимножеств троек.
        var pool = b.ToList();
        foreach (var c in a)
        {
            var i = pool.FindIndex(d => d.Id == c.Id && d.Text == c.Text && SameCovers(c.Covers, d.Covers));
            if (i < 0) return false;
            pool.RemoveAt(i);
        }
        return true;
    }

    // Covers — множество строк: порядок и дубли внутри критерия не важны; null ≡ пустой
    // список (NormalizeCovers пустой список в null превращает).
    private static bool SameCovers(List<string>? a, List<string>? b) =>
        CoverSet(a).SetEquals(CoverSet(b));

    private static HashSet<string> CoverSet(List<string>? covers) =>
        covers is null
            ? new HashSet<string>(StringComparer.Ordinal)
            : covers.Distinct(StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);
}