namespace ClaudeHomeServer.Models;

// Триггеры остановок режима «Командная реализация» (Э4). В автономном режиме худший
// сценарий — практика встала, а человек не знает, ждёт она его или умерла: поэтому любая
// остановка = карточка в ленте с причиной и кнопками + уведомление и web push.
// Молчаливых пауз не бывает. См. docs/architecture/team-implement-mode.md, «Эскалация и остановки».
public enum TeamEscalationKind
{
    // Исполнитель доложил о блокере (chats_report_up с пометкой «нужна помощь»)
    Blocker,
    // Под-задача провалилась дважды: одна перевыдача уже была
    TaskFailed,
    // Расхождение с планом: нужны файлы вне владения, объём вырос (маркер координатора)
    PlanDeviation,
    // Проверка (сборка/тесты) красная после попыток починки (маркер координатора)
    CheckFailed,
    // Нужно продуктовое решение: два рабочих варианта. Живой вопрос координатора идёт
    // ASK-карточкой (маркер <escalate:decision> из протокола ушёл — парсер терпит его как
    // фолбэк); карточки этого вида публикуют сторожи вне хода координатора (молчаливый тупик,
    // прерванный ход) — у них остаётся поле свободного ответа.
    ProductDecision,
    // Исчерпан бюджет итерации: следующая волна не стартует
    BudgetExhausted,
    // Волна не двигается дольше таймаута — страховка от молчаливого зависания
    WaveStalled,
    // Не эскалация, а гейт: авто-волны сняты, волна закрыта — «Запустить следующую?»
    WaveGate,
    // Человек нажал «Остановить»: текущие исполнители дорабатывают, новые не стартуют
    Stopped,
    // Не остановка, а информация (Э5): по новой вводной развёрнута добавочная волна.
    // При авто-волнах она не ждёт клика — сама вводная человека и есть точка контроля,
    // поэтому карточка лишь показывает состав и даёт кнопку «Остановить».
    WaveAdded,
    // Тупик в волне (Э8): координатор не знает, как действовать дальше — требования неясны.
    // Волны встают на паузу, практика уходит в интервью, а после ответов человек получает
    // план vN на подтверждение. Кнопок нет: ответы идут ASK-карточками интервью.
    NeedsClarification,
    // Сторож фичи (В2-W2, orchestrator-guard): оркестратор фичи не отвечает на напоминания —
    // счётчик безрезультатных дошёл до порога. Карточка живёт в ключевом чате фичи, чат не
    // штаб (TeamImplement не задан): координатора нет, ход-реакция не публикуется — действие
    // кнопки исполняет вертикаль Tasks (сброс счётчика сторожа, пауза, «взять вручную»).
    FeatureStalled,
    // Исход обсуждения (D1, ADR-043 §1.6): обсуждающая механика кончилась без маркера
    // `<team:outcome …>` и без факта tasks_start_feature в ходе. Карточку ставит конец хода
    // механики (TeamTurnCompletionService) — молча обсуждение не кончается. Кнопки: «Завести
    // фичу» (координатору уходит ход-решение, стартует фичу) и «Не пошло» (карточка гаснет,
    // ход координатору не уходит — обсуждению здесь конец).
    DiscussionOutcome,
}

public static class TeamEscalationKindExtensions
{
    // Wire-токен для фронта (camelCase) — по нему Кира выбирает иконку и текст карточки
    public static string ToWireToken(this TeamEscalationKind kind) => kind switch
    {
        TeamEscalationKind.Blocker => "blocker",
        TeamEscalationKind.TaskFailed => "taskFailed",
        TeamEscalationKind.PlanDeviation => "planDeviation",
        TeamEscalationKind.CheckFailed => "checkFailed",
        TeamEscalationKind.ProductDecision => "productDecision",
        TeamEscalationKind.BudgetExhausted => "budgetExhausted",
        TeamEscalationKind.WaveStalled => "waveStalled",
        TeamEscalationKind.WaveGate => "waveGate",
        TeamEscalationKind.Stopped => "stopped",
        TeamEscalationKind.WaveAdded => "waveAdded",
        TeamEscalationKind.NeedsClarification => "needsClarification",
        TeamEscalationKind.FeatureStalled => "feature_stalled",
        TeamEscalationKind.DiscussionOutcome => "discussionOutcome",
        _ => "blocker",
    };

    // Информационная карточка (Э5): практика не остановлена, работа идёт — такая карточка
    // не переводит режим в «ждёт решения» и не гасит отсечку таймаута волны.
    public static bool IsInformational(this TeamEscalationKind kind) =>
        kind == TeamEscalationKind.WaveAdded;
}

// Кнопка карточки эскалации. Id — стабильный wire-токен (по нему бэкенд узнаёт решение),
// Label — подпись для человека. Ответ можно дать и обычным сообщением в чат: кнопки лишь
// избавляют от набора текста, особого протокола за ними нет.
public sealed record TeamEscalationAction(string Id, string Label);

// Карточка остановки в ленте штаба: причина, детали и кнопки. Живёт в истории чата
// (StoredTeamEscalationMessage) — переживает рестарт, как карточка плана.
public class TeamEscalation
{
    public string Id { get; init; } = Guid.NewGuid().ToString();
    public TeamEscalationKind Kind { get; init; }
    // Заголовок карточки: «Исполнитель застрял: …», «Задача „…" не удалась дважды»
    public string Title { get; init; } = "";
    // Развёрнутая причина: текст блокера, вывод проверки, сводка расхода бюджета
    public string Details { get; init; } = "";
    // Задача трекера, к которой относится остановка (блокер, провал, зависшая волна)
    public string? TaskId { get; init; }
    // Название задачи (волна 1 team-blocker-honest): кэш на момент публикации, чтобы
    // карточка эскалации могла показать его в диалоге снятия — раньше подставлялся
    // заголовок самой карточки («Исполнитель застрял: …»), и человек не видел, какую
    // задачу закрывает (дефект 1430b732). Снимок, а не live-резолв: между публикацией
    // и решением задачу могли переименовать — карточка остаётся про исходный момент.
    // Setter: подтягивается в PublishTeamEscalationAsync одним резолвом для всех мест
    // создания, после самого создания (init был бы слишком узким).
    public string? TaskTitle { get; set; }
    // Номер волны на момент остановки — для текста «Волна 2 закрыта»
    public int Wave { get; init; }
    public IReadOnlyList<TeamEscalationAction> Actions { get; init; } = [];
    // Персона-автор карточки (Э8): всё, что штаб говорит человеку, идёт от лица координатора —
    // аватар и имя в шапке. Пишется В МОМЕНТ публикации, поэтому смена координатора не
    // переписывает историю: старые карточки сохраняют исходного автора. null — персоны у
    // штаба нет, карточка и уведомление деградируют до обезличенного текста.
    public string? PersonaId { get; set; }
    public DateTime CreatedAt { get; init; } = DateTime.UtcNow;
    // Решение человека: карточка гаснет, id выбранной кнопки уходит координатору ходом
    public bool Resolved { get; set; }
    public string? ChosenActionId { get; set; }
    // Пояснение к СНЯТИЮ карточки не человеком (волна 1 team-blocker-honest): координатор
    // снял блокер сам — переписал задачу, ответил исполнителю или закрыл снятой — и карточка
    // погасла по факту. Текст идёт в подпись «Снят штабом: …» в ленте (Кира подхватит форму
    // в волне 3). Для кнопок человека остаётся null: карточка уже горела достаточно долго.
    public string? ResolutionNote { get; set; }
    // Сколько повторных напоминаний по этой карточке уже ушло (сторож ожидания, тик раз в
    // минуту): максимум два — через час после публикации и через четыре после первого.
    // Живёт на карточке в истории чата, чтобы переживать рестарт сервера и после него не
    // начинать оклик заново.
    public int RemindersSent { get; set; }
    // Момент последнего напоминания — от него считается интервал до следующего.
    public DateTime? LastReminderAt { get; set; }
}

// Кнопки по типу остановки — ровно те, что в таблице продуктового плана.
// Продуктовое решение кнопок не имеет: варианты формулирует координатор текстом,
// человек отвечает сообщением в чат.
public static class TeamEscalationActions
{
    public static IReadOnlyList<TeamEscalationAction> For(TeamEscalationKind kind) => kind switch
    {
        TeamEscalationKind.Blocker =>
        [
            new("answer", "Ответить"),
            new("reassign", "Отдать другому"),
            // L1 (фикс-волна): источник правды — бэкенд. Кира снимет хардкод у себя
            new("drop", "Снять задачу у исполнителя"),
        ],
        TeamEscalationKind.TaskFailed =>
        [
            new("reassign", "Отдать другому"),
            new("skip", "Пропустить"),
            new("finish", "Завершить"),
        ],
        TeamEscalationKind.PlanDeviation =>
        [
            new("allow", "Разрешить"),
            new("keepPlan", "Оставить в плане"),
            new("rebuildWave", "Пересобрать волну"),
        ],
        TeamEscalationKind.CheckFailed =>
        [
            new("keepFixing", "Чинить дальше"),
            new("finishWithIssues", "Завершить с замечаниями"),
        ],
        TeamEscalationKind.BudgetExhausted =>
        [
            new("addBudget", "Добавить бюджет"),
            new("finish", "Завершить итерацию"),
        ],
        TeamEscalationKind.WaveStalled =>
        [
            new("restart", "Перезапустить"),
            // L1 (фикс-волна): источник правды — бэкенд
            new("drop", "Снять задачу у исполнителя"),
            new("finish", "Завершить"),
        ],
        TeamEscalationKind.WaveGate =>
        [
            new("runNext", "Запустить"),
            new("editRest", "Изменить остаток плана"),
            new("finish", "Завершить итерацию"),
        ],
        TeamEscalationKind.Stopped =>
        [
            new("resume", "Продолжить"),
            new("finish", "Завершить итерацию"),
        ],
        // Добавочная волна уже идёт: единственное действие — передумать и остановить её
        TeamEscalationKind.WaveAdded => [new("stop", "Остановить")],
        // Сторож фичи (В2-W2): три действия контракта с фронтом (В2-W2F). Порядок —
        // часть контракта: «Продолжить», «Пауза», «Взять вручную».
        TeamEscalationKind.FeatureStalled => [
            new("continue", "Продолжить"),
            new("pause", "Пауза"),
            new("take_manual", "Взять вручную"),
        ],
        // Исход обсуждения (D1, ADR-043 §1.6): два выхода из обсуждения без исхода.
        // «Завести фичу» — координатору уходит ход-решение и стартует фичу;
        // «Не пошло» — карточка гаснет, ход координатору не уходит.
        TeamEscalationKind.DiscussionOutcome => [
            new("startFeature", "Завести фичу"),
            new("decline", "Не пошло"),
        ],
        _ => [],
    };

    // Карточка WaveStalled БЕЗ «Снять» (D2, ревью 2026-08-17; D3, приёмка круга 2): таковы
    // карточка мёртвой зоны конвейера (TeamWaveService.CheckDeadZoneStall — TaskId нет, ветка
    // drop ничего не снимала бы) и карточка таймаута волны с несколькими молчащими под-задачами
    // (одна кнопка не может снять их все — снимать пришлось бы первую попавшую). Подпись, не
    // отражающая последствие, хуже отсутствия кнопки; «Перезапустить» и «Завершить» работают
    // при любом составе.
    public static IReadOnlyList<TeamEscalationAction> WithoutDrop() =>
    [
        new("restart", "Перезапустить"),
        new("finish", "Завершить"),
    ];
}
