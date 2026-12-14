using System.Globalization;
using System.Text;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Tasks.Projector; // FeatureProjector.IsPaused — та же пауза, что у гейта запуска
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Services.Tasks;

// Подсказка оркестратору после доклада (фича 446f75cc, разрез f7f0b82b §1): ЕДИНСТВЕННЫЙ
// сборщик блока «### Подсказка по докладу», который добавляется в хвост УЖЕ существующей
// реакции на доклад задачи фичи. Её вызывают три пути доставки: прямая реакция/очередь/
// сверка (TaskExecutionService.SendDelegatorReactionAsync), карточка снятия паузы и шаг 0
// будильника (через BuildGroupLines). Предпросмотр редактора (REST report-hint-preview)
// зовёт ту же Build — своей сборки текста у фронта нет.
//
// Формула брифа: что сдано → что сверить → что сделать или почему остановиться → чем
// подтвердить. Факты — ТОЛЬКО из трекера (заголовок, модель, автор и текст отчёта не
// разбираются); SHA — только из проверяемого источника TaskItem.Pregate.Sha. Текст этапа
// OnReportPrompt уточняет проверки, но НЕ определяет доступы, следующий этап или исход
// задачи (И9): поле едет в промпт строкой, ни один код по нему не ветвится.
//
// Признак «это поиск» строит 61b051c8 (SearchReviewPair.IsSearchStage — роль review и флаг
// NoVerdict слепка; одноаргументный предикат): здесь его только вызывают и не выводят
// заново (контракт 209f7351). Доставка (TaskExecutionService) передаёт IsSearchStage(task);
// групповые строки выводят признак по каждой задаче группы тем же предикатом. Слепки до
// фичи флага не содержат: читаются как «не поиск» — нейтральное правило ревью без слов
// severity/returned/принятия (разрез f7f0b82b §3).
public static class OrchestratorReportHint
{
    // Ключ конфига тумблера A/B (пилот двух Софий, разрез §5). Единственное место чтения
    // значения — IsDeliveryEnabled; дефолт false до итога пилота.
    public const string EnabledConfigKey = "Tasks:ReportHints:Enabled";

    // Потолок блока подсказки (разрез §1): больше — обрезка с пометкой. 3000 вместо 1500:
    // при старом потолке ревью пачкой от 4 целей, QA на 5 целей и финал на 6 целей резались
    // с хвоста — у финала на 6 целей с текстом этапа от базы оставался только обрывок
    // (замеры в разделе 5.3 черновика текстов подсказок; решение Андрея 14.12). С потолком
    // 3000 финал на 6 целей с текстом этапа 600 знаков (~2100) входит целиком.
    public const int Limit = 3000;

    // Потолок строк доклада в групповой карточке (разрез §1): больше — «и ещё N».
    public const int MaxGroupLines = 5;

    // Заголовок блока — по нему подсказку находят тесты и журнал пилота.
    public const string Header = "### Подсказка по докладу";

    // Источники записи журнала report_hint (что легло в хвост реакции):
    // stage — текст этапа использован; base — текста нет (только база); stale — маршрут или
    // задача изменились, вместо текста строка сверки маршрута.
    public const string SourceBase = "base";
    public const string SourceStage = "stage";
    public const string SourceStale = "stale";

    // Строка вместо текста этапа при устаревании (разрез §1.4): старую команду не выдаём.
    private const string StaleLine =
        "маршрут или задача изменились — сверь карточку и маршрут, старую команду не выполняй.";

    // Тумблер A/B: значение читается в этой единственной точке (конструкторы сервисов-доставщиков
    // вызывают её один раз при построении). Пусто/мусор — false (дефолт до итога пилота).
    public static bool IsDeliveryEnabled(IConfiguration? config) =>
        bool.TryParse(config?[EnabledConfigKey], out var enabled) && enabled;

    // Блок подсказки в хвост реакции. null — подсказка не выдаётся: тумблер выключен
    // (deliveryEnabled=false, 0 блоков доставки при пилоте «без подсказки») или задача вне
    // фичи (у обычной делегации другой протокол — критерий c2 Ф1, текст байт-в-байт).
    //
    // State (эпик, маршрут) вызывающий читает в момент ОТПРАВКИ: пока реакция ждала в очереди
    // занятого чата, маршрут мог смениться — маршрут сверяется до отправки, а не при постановке.
    // reviewTargets — задачи из task.ReviewOf (их Pregate.Sha попадают в факты); null — целей нет.
    public static string? Build(TaskItem task, TaskItem? epic, FeatureWorkflow? route,
        bool isSearch, DateTime now, bool deliveryEnabled,
        IReadOnlyCollection<TaskItem>? reviewTargets = null) =>
        BuildWithSource(task, epic, route, isSearch, now, deliveryEnabled, reviewTargets)?.Text;

    // Текст + источник записи журнала одним вычислением (доработка 52f0bb64, вердикт
    // 5f6615c0): вызывающий передаёт Source в запись report_hint (TaskExecutionService →
    // AppendReportHintJournal) после await отправки, поэтому мутация состояния в этом
    // окне не даёт Reason, противоречащего доставленному тексту.
    public sealed record ReportHint(string Text, string Source);

    // Тело Build: собранный текст и его источник (семантика — ResolveHintSource:
    // stage/base/stale; null — задача вне фичи, блок не выдаётся).
    public static ReportHint? BuildWithSource(TaskItem task, TaskItem? epic, FeatureWorkflow? route,
        bool isSearch, DateTime now, bool deliveryEnabled,
        IReadOnlyCollection<TaskItem>? reviewTargets = null)
    {
        // Тумблер проверяется в этой единственной точке (разрез §5: «читается в одной точке,
        // внутри Build»): OFF — ни одного блока доставки (c3). Предпросмотр (REST) передаёт
        // deliveryEnabled: true — работает и при выключенной доставке (c5).
        if (!deliveryEnabled) return null;
        // Источник null — задача вне фичи (первая строка ResolveHintSource: FeatureId не задан):
        // у обычной делегации другой протокол реакции (критерий c2 Ф1, текст байт-в-байт).
        // Проверка и разрешение источника — одно вычисление: второй слот чтения состояния
        // для записи не нужен (доработка 52f0bb64).
        var source = ResolveHintSource(task, epic, route);
        if (source is null) return null;
        var sb = new StringBuilder();
        sb.AppendLine(Header);
        sb.AppendLine();
        sb.Append("Факты из трекера (на момент доклада, ")
          .Append(now.ToString("dd.MM.yyyy HH:mm", CultureInfo.InvariantCulture))
          .AppendLine(" UTC):");
        // Эпик — только если он найден и это именно эпик этой задачи (сверка по FeatureId:
        // доклад двух эпиков одного чата не смешивается, И1 — эпик берётся по task.FeatureId).
        if (epic is not null && string.Equals(epic.Id, task.FeatureId, StringComparison.Ordinal))
            sb.AppendLine($"- Эпик: «{epic.Title}» (id: {epic.Id})");
        sb.Append("- Задача: «").Append(task.Title).Append($"» (id: {task.Id}), роль: {task.Role}");
        var lane = FirstNonEmpty(task.Lane, task.Stage?.Lane);
        if (lane is not null) sb.Append($", линия: {lane}");
        if (!string.IsNullOrWhiteSpace(task.Stage?.StageId))
            sb.Append($", этап: {task.Stage.StageId}");
        if (!string.IsNullOrWhiteSpace(task.StepRef))
            sb.Append($", stepRef: {task.StepRef}");
        sb.AppendLine($", исход: {OutcomeOf(task, isSearch)}");
        if (task.ReviewOf is { Count: > 0 })
            sb.AppendLine($"- reviewOf: {string.Join(", ", task.ReviewOf)}");
        // SHA — только из TaskItem.Pregate.Sha (своей задачи или целей reviewOf). Нет записи —
        // нет строки SHA (И3): заголовок и отчёт не разбираем, догадок о коммите не даём.
        if (ShaOf(task) is { } ownSha)
            sb.AppendLine($"- SHA (своя задача): {ownSha}");
        foreach (var target in reviewTargets ?? [])
            if (ShaOf(target) is { } targetSha)
                sb.AppendLine($"- SHA (цель {target.Id}): {targetSha}");

        // Правило по роли и исходу (таблица брифа) — исход из трекера, не угадывается.
        if (RuleFor(task, isSearch) is { } rule)
            sb.AppendLine().AppendLine("Правило: " + rule);

        sb.AppendLine();
        if (source == SourceStale)
        {
            // Маршрут сменился / задача снята или заменена / фича на паузе / данных нет —
            // старую команду не выдаём (разрез §1.4, И7).
            sb.AppendLine(StaleLine);
        }
        else if (source == SourceStage)
        {
            // Текст этапа — ЕДИНСТВЕННОЕ чтение OnReportPrompt в доставке; края обрезал стор
            // (Normalize), здесь Trim — на случай слепка, записанного до нормализации.
            sb.AppendLine("Текст этапа (Оркестратору после доклада):");
            sb.AppendLine(task.Stage!.OnReportPrompt!.Trim());
        }
        // SourceBase — текста этапа нет: блок не добавляется, работают база и правило.

        // База — всегда (разрез §1.2): факты заморожены «на момент доклада», актуальность
        // действия сверяет оркестратор; ожидание очереди — не вопрос человеку.
        sb.AppendLine();
        sb.AppendLine("База: сверь текущее состояние фичи и зависимостей — если действие уже " +
                      "выполнено, назови существующую карточку и не дублируй; ожидание очереди " +
                      "— не вопрос человеку.");
        return new ReportHint(Cap(sb.ToString().TrimEnd('\r', '\n'), Limit), source);
    }

    // Источник записи журнала report_hint и выбор секции текста этапа:
    // "stage" — текст этапа использован; "base" — текста нет; "stale" — маршрут или задача
    // изменились (вместо текста — строка сверки маршрута). null — задача вне фичи.
    //
    // Устаревание (разрез §1.4): текст этапа допустим, только если этап Stage.StageId ещё
    // есть в ТЕКУЩЕМ маршруте эпика, задача не снята (withdrawn) и не заменена, фича не на
    // паузе; «не хватает данных для однозначной связи» (эпик/маршрут/слепок отсутствуют) —
    // тоже stale: лучше сверка маршрута, чем старая команда.
    public static string? ResolveHintSource(TaskItem task, TaskItem? epic, FeatureWorkflow? route)
    {
        if (task.FeatureId is null) return null;
        if (epic is null || route is null || epic.Role != TaskRoles.Feature) return SourceStale;
        if (!string.Equals(epic.Id, task.FeatureId, StringComparison.Ordinal)) return SourceStale;
        if (task.Verification?.Verdict == TaskVerdicts.Withdrawn) return SourceStale;
        if (FeatureProjector.IsPaused(epic)) return SourceStale;
        var stageId = task.Stage?.StageId;
        if (string.IsNullOrWhiteSpace(stageId) ||
            route.Stages.All(s => !string.Equals(s.Id, stageId, StringComparison.Ordinal)))
            return SourceStale;
        return string.IsNullOrWhiteSpace(task.Stage!.OnReportPrompt) ? SourceBase : SourceStage;
    }

    // Строки группового доклада (разрез §2.2): карточка снятия паузы и шаг 0 будильника.
    // На каждый доклад — одна строка: id + факты + правило по роли и исходу; связь
    // «строка ↔ id задачи» сохранена. Текст этапа OnReportPrompt В ГРУППУ НЕ ПОПАДАЕТ
    // (разрез §1): в группе нет ни слепков, ни адресной секции этапа. На группу причин
    // (feature_paused / awaiting_human) — заголовок и не более MaxGroupLines строк, дальше
    // «и ещё N». Формулировки двух путей совпадают по построению — это одна функция
    // (комментарий FeatureWatchService.cs:410 «свой текст про доклады не пишем»).
    // Возврат по группам причин при отказе доставки (Restore) не трогается — он живёт в
    // вызывающих сторонах (TaskManager.Take/Restore).
    public static IReadOnlyList<string> BuildGroupLines(IReadOnlyList<ReportReactionTake> taken)
    {
        var lines = new List<string>();
        foreach (var group in taken.GroupBy(t => t.Reason))
        {
            // Заголовки — прежние (S2): текст про паузу только для feature_paused, сдачи,
            // ждавшие решения человека, — свой заголовок.
            var header = group.Key == DelegatorReportReasonCodes.AwaitingHuman
                ? "Сдачи, ждавшие решения человека"
                : "Доклады за паузу без реакции";
            var sb = new StringBuilder();
            sb.Append("\n\n").Append(header)
              .Append(" (на момент доклада — сверь текущее состояние; если действие уже выполнено, ")
              .Append("назови существующую карточку и не дублируй; ожидание очереди — не вопрос ")
              .AppendLine("человеку):");
            var shown = 0;
            foreach (var take in group)
            {
                if (shown >= MaxGroupLines) break;
                shown++;
                var t = take.Task;
                // Признак поиска по каждой задаче группы — тем же предикатом 61b051c8
                // (SearchReviewPair.IsSearchStage): у строк паузы/будильника нет своего
                // isSearch, вывод только структурный (роль review + флаг NoVerdict слепка),
                // имя и цепочки этапов не читаются. Старый слепок без флага — «не поиск».
                var tIsSearch = SearchReviewPair.IsSearchStage(t);
                var rule = RuleFor(t, tIsSearch)
                           ?? "прими решение по правилам доклада шага фичи";
                sb.Append('\n').Append('•').Append(" «").Append(t.Title)
                  .Append($"» (id: {t.Id}) — {t.Role}, {OutcomeOf(t, tIsSearch)}: {rule}");
            }
            var rest = group.Count() - shown;
            if (rest > 0)
                sb.Append("\nИ ещё ").Append(rest).AppendLine(" — все в карточке эпика.");
            lines.Add(sb.ToString());
        }
        return lines;
    }

    // Правило по роли и исходу — строка на каждый случай (таблица брифа, разрез §1.3).
    //
    // Поисковое правило (isSearch=true) НЕ содержит слов severity/returned/«вердикт» (И2,
    // случай b5504198): кандидаты поиска — не суждение, а список на проверку тех же целей.
    // Нейтральное правило ревью без вердикта (старые слепки без флага 61b051c8,
    // контракт 209f7351) — те же ограничения: только те же цели и SHA.
    private static string? RuleFor(TaskItem task, bool isSearch)
    {
        switch (task.Role)
        {
            case TaskRoles.Review:
                if (isSearch)
                    return "результат поиска — кандидаты, а не решение: проверь, что проверка " +
                           "покрыла те же цели и тот же SHA кода. Даже при пустом списке " +
                           "кандидатов — выполни обязательную проверку. Не решай за проверяющего — " +
                           "передай проверке тех же целей готовый список.";
                return task.Verification?.Verdict switch
                {
                    TaskVerdicts.Returned =>
                        "возврат: создай ОДНУ доработку по маршруту (tasks_create с ролью rework, " +
                        "reviewOf на этот вердикт), сохрани stepRef, ветку и эпик — новый шаг не заводи.",
                    TaskVerdicts.Accepted or TaskVerdicts.AcceptedWithRemarks =>
                        "принято: сверь обязательные замечания и зависимости на всех линиях; " +
                        "продвигай только разрешённые шаги.",
                    TaskVerdicts.Withdrawn => null, // снятая задача — staleness выше, правила нет
                    // Ревью без вердикта (в т.ч. поиск, у которого суждение снято при записи):
                    // нейтральное правило — только те же цели и SHA (контракт 209f7351).
                    _ => "проверка: убедись, что проверка покрыла те же цели и тот же SHA кода — " +
                         "следующий шаг реши по маршруту.",
                };
            case TaskRoles.Rework:
                return "доработка сдана: повторное ревью оценивает доработку, а не старую сдачу — " +
                       "попроси проверить прежние блокеры и новые проблемы в изменённых строках.";
            case TaskRoles.Qa:
                return "qa: разделяй обязательные исправления и рекомендации; рекомендации " +
                       "приёмку не блокируют.";
            case TaskRoles.Final:
                // «Принятый финал ≠ мерж» — ВСЕГДА (разрез §1.3): финал не даёт права на
                // мерж/push/выкатку при любом исходе.
                return "принятый финал ≠ мерж: финал не даёт права мержить, пушить или выкатывать — " +
                       "мерж и выкатка отдельное решение человека.";
            case TaskRoles.Step:
            case TaskRoles.Cut:
            case TaskRoles.Design:
            case TaskRoles.Plan:
            case TaskRoles.Interview:
                // И4: сдача ≠ приёмка — зависимые шаги не стартуют до вердикта ревью; вердикт
                // себе не назначаем (разрез §1, попутная правка базового текста).
                return "сдача ≠ приёмка, следующий шаг — после вердикта ревью; ревью назначается " +
                       "отдельной задачей review по маршруту.";
            default:
                // consult/merge/неизвестная роль — только база (решений по ним маршрут не требует).
                return null;
        }
    }

    // Исход из трекера (не угадывается по заголовку/отчёту): ревью/проверка/финал — вердикт,
    // остальные — сдача по статусу. Для поиска исход всегда «сдана»: суждение у поиска снято
    // при записи (61b051c8), а слова returned/вердикт в поисковой подсказке запрещены (И2).
    private static string OutcomeOf(TaskItem task, bool isSearch)
    {
        if (!isSearch)
        {
            switch (task.Verification?.Verdict)
            {
                case TaskVerdicts.Returned: return "returned";
                case TaskVerdicts.Accepted: return "accepted";
                case TaskVerdicts.AcceptedWithRemarks: return "accepted с замечаниями";
                case TaskVerdicts.Withdrawn: return "withdrawn";
            }
        }
        return task.Status == TaskItemStatus.Done ? "сдана" : "в работе";
    }

    // SHA только из проверяемого источника — TaskItem.Pregate.Sha (И3). Пустая запись не считается.
    private static string? ShaOf(TaskItem task) =>
        string.IsNullOrWhiteSpace(task.Pregate?.Sha) ? null : task.Pregate!.Sha;

    private static string? FirstNonEmpty(string? a, string? b) =>
        !string.IsNullOrWhiteSpace(a) ? a : (!string.IsNullOrWhiteSpace(b) ? b : null);

    // Обрезка с пометкой: потолок Limit символов ВМЕСТЕ с пометкой (разрез §1). Резка по
    // кодовым позициям: граница может разорвать суррогатную пару — висящий старший суррогат
    // отбрасываем (образец — TaskExecutionService.BuildStageSummary).
    private static string Cap(string text, int limit)
    {
        if (text.Length <= limit) return text;
        const string mark = "…(подсказка обрезана)";
        var cut = text.AsSpan(0, Math.Max(0, limit - mark.Length));
        if (cut.Length > 0 && char.IsHighSurrogate(cut[^1])) cut = cut.Slice(0, cut.Length - 1);
        return cut.ToString() + mark;
    }
}