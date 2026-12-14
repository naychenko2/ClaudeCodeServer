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
// OnReportPrompt и варианты по исходам уточняют проверки, но НЕ определяют доступы,
// следующий этап или исход задачи (И9): поле едет в промпт строкой, ни один код по нему
// не ветвится.
//
// Исход задачи считает ОДНА функция ResolveOutcome (контракт v1 §2): ключи — из той же
// таблицы WorkflowRules.ReportOutcomeKeys, второй реализации ключей нет. В сборщике
// выбирается РОВНО ОДИН текст (контракт v1 §3): точный ключ исхода → общий OnReportPrompt
// → без пользовательского текста; источник записи — outcome/stage/base/stale. Блок
// ограничивается потолком Limit вместе с пометкой (контракт v1 §6): при нехватке места
// режутся имена и цели, а заголовок, выбранный текст и база не режутся.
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

    // Потолок блока подсказки (контракт v1 §6): 3000 на ВЕСЬ блок вместе с пометкой.
    // При нехватке места блок НЕ режется с хвоста (старая резка срезала бы команду и базу —
    // решение контракта §6): место резервируется под заголовок, выбранный текст этапа и
    // базу; сокращаются имена (§6.2), затем убираются цели с конца с пометкой (§6.3), и
    // если минимальные факты всё равно не влезают — блок сверки вместо обрывка команды
    // (§6.4). 3000 вместо прежних 1500 — решение Андрея 14.12 (замеры в §5.3 черновика).
    public const int Limit = 3000;

    // Потолок строк доклада в групповой карточке (разрез §1): больше — «и ещё N».
    public const int MaxGroupLines = 5;

    // Заголовок блока — по нему подсказку находят тесты и журнал пилота.
    public const string Header = "### Подсказка по докладу";

    // Источники записи журнала report_hint (что легло в хвост реакции):
    // outcome — использован вариант текста этапа под исход задачи; stage — использован
    // общий текст этапа; base — текста нет (только база); stale — маршрут или задача
    // изменились, вместо текста строка сверки маршрута.
    public const string SourceOutcome = "outcome";
    public const string SourceBase = "base";
    public const string SourceStage = "stage";
    public const string SourceStale = "stale";

    // Строка вместо текста этапа при устаревании (разрез §1.4): старую команду не выдаём.
    private const string StaleLine =
        "маршрут или задача изменились — сверь карточку и маршрут, старую команду не выполняй.";

    // Потолок имени эпика/задачи в фактах (контракт v1 §6.2): после — «…» с отсылкой к
    // карточке; отсылкой служит id задачи в той же строке фактов.
    private const int FactTitleLimit = 80;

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

    // Замороженный снимок подсказки (доработка 52f0bb64, вердикт 5f6615c0): Text и Source
    // вычислены ОДНИМ проходом до отправки, поэтому мутация состояния в окне await не даёт
    // записи журнала, противоречащей доставленному тексту. Outcome — ключ исхода задачи
    // (ResolveOutcome; null — у ролей без исходов), Truncated/GoalsShown/GoalsTotal —
    // счётчики сокращения сводки целей (контракт v1 §5-§6): GoalsShown < GoalsTotal или
    // fallback-блок сверки — Truncated=true; при сокращении не было они равны.
    public sealed record ReportHint(
        string Text, string Source, string? Outcome,
        bool Truncated, int GoalsShown, int GoalsTotal);

    // Тело Build: собранный текст, его источник и счётчики сводки одним вычислением
    // (Resolve). null — задача вне фичи, блок не выдаётся.
    public static ReportHint? BuildWithSource(TaskItem task, TaskItem? epic, FeatureWorkflow? route,
        bool isSearch, DateTime now, bool deliveryEnabled,
        IReadOnlyCollection<TaskItem>? reviewTargets = null)
    {
        // Тумблер проверяется в этой единственной точке (разрез §5: «читается в одной точке,
        // внутри Build»): OFF — ни одного блока доставки (c3). Предпросмотр (REST) передаёт
        // deliveryEnabled: true — работает и при выключенной доставке (c5).
        if (!deliveryEnabled) return null;
        // Проверка «вне фичи», сверка маршрута, исход и выбор текста — одно вычисление:
        // второй слот чтения состояния для записи не нужен (доработка 52f0bb64).
        var resolvedOpt = Resolve(task, epic, route, isSearch);
        if (resolvedOpt is null) return null;
        // Значение, а не Nullable<Resolved>: локальные функции ниже захватывают его, и
        // state-анализ nullability к захваченной переменные не протягивается.
        var resolved = resolvedOpt.Value;

        // Неизменяемые секции (контракт v1 §6.1): заголовок, команда (выбранный текст или
        // строка сверки) и база не режутся — под них место резервируется первым.
        var head = Header + "\n\n";
        var factsIntro = "Факты из трекера (на момент доклада, "
            + now.ToString("dd.MM.yyyy HH:mm", CultureInfo.InvariantCulture) + " UTC):\n";
        // Правило по роли и исходу (таблица брифа) — исход из трекера, не угадывается.
        // Про ревью — только если в маршруте ниже есть review (§6 правила подготовительных
        // этапов): обещать ревью, которого маршрут не даёт, нельзя.
        var rule = RuleFor(task, isSearch, RouteHasReviewBelow(route, task.Stage?.StageId));
        var ruleBlock = rule is null ? "" : "\nПравило: " + rule + "\n";
        var commandBlock = resolved.Source switch
        {
            SourceStale => StaleLine + "\n",
            // Текст этапа — ЕДИНСТВЕННОЕ чтение OnReportPrompt/вариантов в доставке; края
            // обрезал стор (Normalize), Trim в Resolve — на случай слепка до нормализации.
            SourceStage or SourceOutcome =>
                "Текст этапа (Оркестратору после доклада):\n" + resolved.Text + "\n",
            // SourceBase — текста этапа нет: блок не добавляется, работают база и правило.
            _ => "",
        };
        // База — всегда (разрез §1.2): факты заморожены «на момент доклада», актуальность
        // действия сверяет оркестратор; ожидание очереди — не вопрос человеку.
        var baseBlock = "База: сверь текущее состояние фичи и зависимостей — если действие уже "
            + "выполнено, назови существующую карточку и не дублируй; ожидание очереди — не "
            + "вопрос человеку.\n";
        // Два перевода строки-разделителя — между правилом и командой и между командой и базой
        // (раскладка прежняя: формат блока без переполнения не меняется, контракт v1 §6).
        var reserved = head.Length + factsIntro.Length + ruleBlock.Length
            + 2 + commandBlock.Length + baseBlock.Length;

        // Факты — ТОЛЬКО из трекера; SHA — только из TaskItem.Pregate.Sha (И3). Нет записи —
        // нет строки SHA (заголовок и отчёт не разбираем, догадок о коммите не даём).
        // Эпик — только если он найден и это именно эпик этой задачи (сверка по FeatureId:
        // доклад двух эпиков одного чата не смешивается, И1 — эпик берётся по task.FeatureId).
        var epicId = epic is not null && string.Equals(epic.Id, task.FeatureId, StringComparison.Ordinal)
            ? epic.Id : null;
        string EpicLine(string? title) =>
            title is null || epicId is null ? "" : $"- Эпик: «{title}» (id: {epicId})\n";
        var epicTitle = epicId is null ? null : epic!.Title;
        var taskLine = BuildTaskLine(task, isSearch, task.Title);
        var reviewOfLine = task.ReviewOf is { Count: > 0 }
            ? $"- reviewOf: {string.Join(", ", task.ReviewOf)}\n" : "";
        var ownShaLine = ShaOf(task) is { } ownSha ? $"- SHA (своя задача): {ownSha}\n" : "";
        var goalLines = new List<string>();
        foreach (var target in reviewTargets ?? [])
            if (ShaOf(target) is { } targetSha)
                goalLines.Add($"- SHA (цель {target.Id}): {targetSha}\n");
        var goalsTotal = goalLines.Count;
        var goalsLen = goalLines.Sum(l => l.Length);

        ReportHint Hint(string text, bool truncated, int shown) =>
            new(text.TrimEnd('\r', '\n'), resolved.Source, resolved.Outcome, truncated, shown, goalsTotal);

        string Assemble(string? epicTitle, string taskTitle, int shownGoals, bool withMarker)
        {
            var sb = new StringBuilder();
            sb.Append(head).Append(factsIntro).Append(EpicLine(epicTitle))
              .Append(BuildTaskLine(task, isSearch, taskTitle))
              .Append(reviewOfLine).Append(ownShaLine);
            for (var i = 0; i < shownGoals; i++) sb.Append(goalLines[i]);
            if (withMarker) sb.Append(SummaryMarker(goalsTotal, shownGoals));
            sb.Append(ruleBlock).Append('\n').Append(commandBlock).Append('\n').Append(baseBlock);
            return sb.ToString();
        }

        // §6.2-§6.3 — порядок при нехватке места: сначала полные имена; затем сокращённые
        // имена; затем удаление целей с конца (наибольший входивший префикс — это и есть
        // «убирать с конца, по строке») с пометкой серверными числами.
        // Замер ВЕТВЬЮ, которую печатает Assemble: строка эпика — с epicTitle, а не с
        // заголовком задачи (блокер be039075: недомер = Title эпика − Title задачи,
        // полная ветка проходила замер, а блок превышал потолок).
        if (reserved + EpicLine(epicTitle).Length + taskLine.Length
            + reviewOfLine.Length + ownShaLine.Length + goalsLen <= Limit)
            return Hint(Assemble(epicTitle, task.Title, goalsTotal, false), false, goalsTotal);

        var epicShort = epicTitle is null ? null : ShortenTitle(epicTitle);
        var taskShort = ShortenTitle(task.Title);
        var shortFacts = reserved + EpicLine(epicShort).Length
            + BuildTaskLine(task, isSearch, taskShort).Length
            + reviewOfLine.Length + ownShaLine.Length + goalsLen;
        if (shortFacts <= Limit)
            return Hint(Assemble(epicShort, taskShort, goalsTotal, false), false, goalsTotal);

        // Цели убираются с конца, по строке (контракт v1 §6.3): наибольший K, при котором
        // минимальные факты + пометка + K строк целей влезают в потолок.
        var minimal = shortFacts - goalsLen; // факты без строк целей
        var lens = new int[goalsTotal];
        var prefix = 0;
        for (var i = 0; i < goalsTotal; i++) { lens[i] = goalLines[i].Length; prefix += lens[i]; }
        var best = -1;
        for (var k = goalsTotal; k >= 0; k--)
        {
            if (minimal + prefix + SummaryMarker(goalsTotal, k).Length <= Limit) { best = k; break; }
            if (k > 0) prefix -= lens[k - 1];
        }
        if (best >= 0)
            return Hint(Assemble(epicShort, taskShort, best, true), true, best);

        // §6.4 — минимальные факты всё равно не влезают: блок сверки ВМЕСТО обрывка команды
        // (заголовок, строка сверки, база). Команда сюда не входит целиком и не рвётся.
        var fallback = head + $"факты не помещаются — сверь карточку {task.Id} и маршрут\n\n"
            + baseBlock;
        return new ReportHint(fallback.TrimEnd('\r', '\n'), SourceBase, resolved.Outcome,
            true, 0, goalsTotal);
    }

    // Строка фактов о задаче: id, роль, линия, этап, stepRef и исход. Имя задачи — параметр:
    // для сокращённого варианта (§6.2) передаётся уже урезанное.
    private static string BuildTaskLine(TaskItem task, bool isSearch, string title)
    {
        var lane = FirstNonEmpty(task.Lane, task.Stage?.Lane);
        var sb = new StringBuilder();
        sb.Append("- Задача: «").Append(title).Append($"» (id: {task.Id}), роль: {task.Role}");
        if (lane is not null) sb.Append($", линия: {lane}");
        if (!string.IsNullOrWhiteSpace(task.Stage?.StageId))
            sb.Append($", этап: {task.Stage.StageId}");
        if (!string.IsNullOrWhiteSpace(task.StepRef))
            sb.Append($", stepRef: {task.StepRef}");
        // Исход — статус/вердикт из трекера, не угадан по отчёту (отчёт и заголовок не
        // читаются); ключевое имя исхода для выбора текста — ResolveOutcome.
        sb.Append($", исход: {OutcomeOf(task, isSearch)}");
        return sb.Append('\n').ToString();
    }

    // Сокращение имени (§6.2): после 80 знаков — «…»; отсылка к карточке — id в строке фактов.
    // Граница режется по кодовым позициям: висящий старший суррогат отбрасываем.
    private static string ShortenTitle(string title)
    {
        if (title.Length <= FactTitleLimit) return title;
        var cut = FactTitleLimit;
        if (char.IsHighSurrogate(title[cut - 1])) cut--;
        return title[..cut] + '…';
    }

    // Пометка сокращённой сводки (контракт v1 §6.3): числа серверные, клиент их не вычисляет.
    private static string SummaryMarker(int total, int shown) =>
        $"Сводка сокращена: показаны {shown} из {total} целей. "
        + "Полный список — в карточке задачи.\n";

    // Источник записи журнала report_hint, исход и выбор секции текста одним проходом.
    //
    // Устаревание (контракт v1 §3, разрез §1.4): текст этапа допустим, только если этап
    // Stage.StageId есть в ТЕКУЩЕМ маршруте эпика И не расходится со снимком по роли,
    // линии или режиму поиска; задача не снята (withdrawn) и не заменена; фича не на паузе;
    // «не хватает данных для однозначной связи» (эпик/маршрут/слепок отсутствуют) — тоже
    // stale: лучше сверка маршрута, чем старая команда. Переименование шаблона или этапа
    // (Title) устареванием НЕ считается — имя не сверяется.
    //
    // Выбор текста — ровно один (контракт v1 §3): точный ключ исхода → общий OnReportPrompt
    // → без пользовательского текста. Источник: outcome → stage → base.
    private static Resolved? Resolve(TaskItem task, TaskItem? epic, FeatureWorkflow? route,
        bool isSearch)
    {
        if (task.FeatureId is null) return null; // задача вне фичи — подсказки нет
        var outcome = ResolveOutcome(task, isSearch);
        Resolved Stale() => new(SourceStale, outcome, null);
        if (epic is null || route is null || epic.Role != TaskRoles.Feature) return Stale();
        if (!string.Equals(epic.Id, task.FeatureId, StringComparison.Ordinal)) return Stale();
        if (task.Verification?.Verdict == TaskVerdicts.Withdrawn) return Stale();
        if (FeatureProjector.IsPaused(epic)) return Stale();
        var stageId = task.Stage?.StageId;
        if (string.IsNullOrWhiteSpace(stageId)) return Stale();
        var routeStage = route.Stages.FirstOrDefault(
            s => string.Equals(s.Id, stageId, StringComparison.Ordinal));
        if (routeStage is null) return Stale();
        // Этап с тем же id, но другой ролью, линией или режимом поиска — это ДРУГОЙ этап:
        // ни общий текст, ни варианты ему не принадлежат.
        if (!string.Equals(routeStage.Role, task.Stage!.Role, StringComparison.Ordinal)) return Stale();
        if (!string.Equals(routeStage.Lane, task.Stage.Lane, StringComparison.Ordinal)) return Stale();
        if ((routeStage.NoVerdict ?? false) != (task.Stage.NoVerdict ?? false)) return Stale();
        if (outcome is not null && task.Stage.OnReportPromptsByOutcome is { } byOutcome
            && byOutcome.TryGetValue(outcome, out var variant)
            && !string.IsNullOrWhiteSpace(variant))
            return new Resolved(SourceOutcome, outcome, variant.Trim());
        return string.IsNullOrWhiteSpace(task.Stage.OnReportPrompt)
            ? new Resolved(SourceBase, outcome, null)
            : new Resolved(SourceStage, outcome, task.Stage.OnReportPrompt.Trim());
    }

    // Источник записи журнала report_hint (outcome/stage/base/stale); null — задача вне фичи,
    // блок не выдаётся. Семантика — та же, что у Resolve; выбор текста выполняет Build.
    public static string? ResolveHintSource(TaskItem task, TaskItem? epic, FeatureWorkflow? route,
        bool isSearch) => Resolve(task, epic, route, isSearch)?.Source;

    private readonly record struct Resolved(string Source, string? Outcome, string? Text);

    // исход задачи — ЕДИНСТВЕННЫЙ вычислитель для доставки, журнала и предпросмотра
    // (контракт v1 §2): ключи берутся из той же таблицы WorkflowRules.ReportOutcomeKeys —
    // второй реализации ключей нет. Выбор идёт по структурным полям: текст отчёта,
    // заголовок, модель и имя этапа не читаются.
    //
    // Прочие роли (cut, design, plan, interview, merge, consult, feature) исхода не имеют:
    // для них — только общий текст. Для поиска исход один («search») при пустом и
    // непустом списке кандидатов: суждение у поиска снято при записи (61b051c8), а слова
    // returned/вердикт в поисковой подсказке запрещены (И2).
    public static string? ResolveOutcome(TaskItem task, bool isSearch) => task.Role switch
    {
        TaskRoles.Step => WorkflowRules.OutcomeDone,
        // Доработка — не исходная сдача: ключ rework_done, а не done.
        TaskRoles.Rework => WorkflowRules.OutcomeReworkDone,
        TaskRoles.Review => isSearch ? WorkflowRules.OutcomeSearch : VerdictOutcomeKey(task),
        TaskRoles.Qa or TaskRoles.Final => VerdictOutcomeKey(task),
        _ => null,
    };

    // Ключ вердикта: review не поиск, qa (включая qa-plan) и final. Вердикта нет —
    // «закрыто без решения» (no_verdict); withdrawn — административное снятие, не исход
    // (задача при этом и так stale).
    private static string? VerdictOutcomeKey(TaskItem task) => task.Verification?.Verdict switch
    {
        TaskVerdicts.Accepted => WorkflowRules.OutcomeAccepted,
        TaskVerdicts.AcceptedWithRemarks => WorkflowRules.OutcomeAcceptedWithRemarks,
        TaskVerdicts.Returned => WorkflowRules.OutcomeReturned,
        TaskVerdicts.Withdrawn => null,
        _ => WorkflowRules.OutcomeNoVerdict,
    };

    // Есть ли в маршруте review НИЖЕ этапа задачи (правило подготовительных этапов):
    // «ниже» — потомок по After (транзитивное замыкание), а не позиция в списке: параллельная
    // ветка review ниже по списку, но не ниже по графу, «ниже» не считается. Этап вне
    // маршрута (устаревание) review ниже не имеет.
    private static bool RouteHasReviewBelow(FeatureWorkflow? route, string? stageId)
    {
        if (route is null || string.IsNullOrWhiteSpace(stageId)) return false;
        var seen = new HashSet<string>(StringComparer.Ordinal) { stageId };
        var added = true;
        while (added)
        {
            added = false;
            foreach (var s in route.Stages)
                if (!seen.Contains(s.Id) && s.After.Any(a => seen.Contains(a)))
                {
                    seen.Add(s.Id);
                    added = true;
                }
        }
        return route.Stages.Any(s => !string.Equals(s.Id, stageId, StringComparison.Ordinal)
            && seen.Contains(s.Id) && s.Role == TaskRoles.Review);
    }

    // Строки группового доклада (разрез §2.2): карточка снятия паузы и шаг 0 будильника.
    // На каждый доклад — одна строка: id + факты + правило по роли и исходу; связь
    // «строка ↔ id задачи» сохранена. Текст этапа OnReportPrompt и варианты по исходам
    // В ГРУППУ НЕ ПОПАДАЮТ (разрез §1, контракт v1 §3): в группе нет ни слепков, ни
    // адресной секции этапа. На группу причин (feature_paused / awaiting_human) —
    // заголовок и не более MaxGroupLines строк, дальше «и ещё N». Формулировки двух путей
    // совпадают по построению — это одна функция (комментарий FeatureWatchService.cs:410
    // «свой текст про доклады не пишем»). Возврат по группам причин при отказе доставки
    // (Restore) не трогается — он живёт в вызывающих сторонах (TaskManager.Take/Restore).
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
                // Маршрута у групповых строк нет — правило про ревью только в нейтральном
                // варианте (контракт v1: «в строках групп то же нейтральное»).
                var rule = RuleFor(t, tIsSearch, reviewBelow: false)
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
    private static string? RuleFor(TaskItem task, bool isSearch, bool reviewBelow)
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
                // себе не назначаем (разрез §1, попутная правка базового текста). Правило про
                // ревью — только когда в маршруте НИЖЕ есть review: обещать ревью, которого
                // маршрут не даёт, нельзя; иначе — нейтральное «следующий шаг — по маршруту».
                return reviewBelow
                    ? "сдача ≠ приёмка, следующий шаг — после вердикта ревью; ревью назначается " +
                      "отдельной задачей review по маршруту."
                    : "сдача ≠ приёмка; следующий шаг — по маршруту.";
            default:
                // consult/merge/неизвестная роль — только база (решений по ним маршрут не требует).
                return null;
        }
    }

    // Исход из трекера для строки фактов (не угадывается по заголовку/отчёту): ревью/проверка/
    // финал — вердикт, остальные — сдача по статусу. Для поиска исход всегда «сдана»: суждение
    // у поиска снято при записи (61b051c8), а слова returned/вердикт в поисковой подсказке
    // запрещены (И2). Ключи для выбора текста и журнала — ResolveOutcome (контракт v1 §2).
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
}