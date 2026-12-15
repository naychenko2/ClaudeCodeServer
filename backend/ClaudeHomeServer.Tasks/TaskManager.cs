using System.Collections.Concurrent;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Tasks.Journal;
using ClaudeHomeServer.Services.Tasks.Projector;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Tasks;

// Задачи: in-memory + data/tasks.json (горячая часть) + data/tasks-cold.json (холодный
// архив Done) — по образцу ProjectManager, но стор разделён: обычный flush пересериализует
// только горячую часть, cold дописывается, когда архив действительно меняется (волна 2, T1).
public class TaskManager : ClaudeHomeServer.Services.Composition.ITaskStatusReader, IDisposable
{
    private readonly ConcurrentDictionary<string, TaskItem> _tasks = new();
    private readonly string _storePath;
    // Холодная часть того же стора. Отдельного корпуса нет: оба файла грузятся в один
    // _tasks, и все читатели (REST GetAll/GetById, MCP list/search/get, UnifiedSearch,
    // FeatureProjector) видят union — состав корпуса не меняется.
    private readonly string _coldStorePath;
    private readonly Lock _saveLock = new();
    // Пара AwaitingHumanSince/Reason: set и clear пишут её целиком под этим локом
    private readonly Lock _awaitLock = new();

    // ─── Сериализация требований фичи (разрез «требования фичи и сходимость», §Конкурентность) ───
    // Замок на ЭПИК: изменение R (acceptance эпика), создание финала, закрытие финала и
    // правка acceptance любой задачи фичи сериализуются по ключу «эпик». Под замком
    // состояние перечитывается (тело Update перечитывает задачу из стора, Create собирает
    // финал из последнего эпика):
    // параллельная правка R эпика либо происходит до (финал получает новые R), либо после
    // (синхронизация настигает уже созданный/открытый финал) — закрыть по устаревшим R
    // невозможно. Образец — _stageDecisionLocks.
    private readonly ConcurrentDictionary<string, Lock> _featureRequirementLocks = new(StringComparer.Ordinal);

    private Lock FeatureRequirementLock(string featureId) =>
        _featureRequirementLocks.GetOrAdd(featureId, _ => new Lock());

    // Тестовый шов атомарности (образец — StaffPlanInterleaveHook): внутри замка эпика,
    // ДО любой мутации правки R эпика. Другой поток (создание/закрытие финала) не
    // вторгается между «прочитал состояние» и «применил правку с синхронизацией» —
    // он ждёт тот же замок.
    internal Action? FeatureEditInterleaveHook { get; set; }

    // Тестовый шов атомарности (доработка 3, вердикт af74085c): срабатывает ТОЛЬКО для
    // правок БЕЗ Acceptance (req.Acceptance == null) — в окне между чтением списка
    // (effAcceptance в UpdateCore) и записью обратно. Проба гонки «правка задачи фичи
    // без acceptance ↔ чистка R эпика»: тест ставит такую правку на паузу в этом окне,
    // параллельная правка эпика (под замком эпика) чистит висящие Covers, затем правку
    // отпускают — безусловная запись обратно затирала бы чистку. Фикс (поле не пишется
    // при req.Acceptance == null) делает это окно безопасным. В проде — null.
    internal Action? AcceptanceWriteBackInterleaveHook { get; set; }

    /// <summary>
    /// Формат записи ТОЛЬКО этого стора. <see cref="JsonFileStore"/> общий для всех сторов,
    /// поэтому опции передаются точечно в <c>JsonFileStore.Save</c> отсюда, а его дефолт
    /// (и, значит, формат остальных сторов) не меняется.
    ///
    /// Что даёт: у дефолтного энкодера System.Text.Json любой не-ASCII символ уезжает в
    /// <c>\uXXXX</c> — кириллическая буква занимает 6 байт вместо 2 в UTF-8. Задачи почти
    /// целиком состоят из русского текста (заголовок, описание, итог), и на проде это
    /// давало 56 МБ файла при ~18 МБ полезных данных. Каждая запись стора — полная
    /// пересериализация, так что лишние байты — это ещё и лишние секунды.
    ///
    /// <c>UnsafeRelaxedJsonEscaping</c> здесь безопасен: файл читает только
    /// System.Text.Json, ни в HTML, ни в JS он не встраивается (наружу задачи уходят
    /// сериализатором ASP.NET со своими опциями). «Unsafe» в имени — ровно про
    /// HTML-контекст, которого у файлового стора нет.
    ///
    /// <c>WriteIndented = false</c> выставлен явно, хотя он и совпадает с дефолтом:
    /// формат стора — осознанное решение, а не побочный эффект чужого дефолта.
    /// </summary>
    private static readonly JsonSerializerOptions SaveOptions = new()
    {
        WriteIndented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /// <summary>
    /// Окно дебаунса записи стора по умолчанию. Переопределяется ключом
    /// <c>Tasks:SaveDebounceMs</c>; 0 и меньше — таймер не заводится вовсе и запись идёт
    /// синхронно, как раньше (нужно тестам и как аварийный откат поведения).
    ///
    /// Почему пять секунд: запись полная — каждый сброс пересериализует горячую часть
    /// tasks.json (см. <see cref="Flush"/>), поэтому при непрерывном потоке правок окно определяет,
    /// как часто перезаписывается горячая часть (запись случается не чаще раза в окно,
    /// см. <see cref="ScheduleSave"/>). Пачка изменений одной задачи подряд (создание →
    /// привязка сессии → статус → подзадачи → итог) укладывается в доли секунды и
    /// схлопывается в одну запись при любом окне. Прежние 1 с были взяты как потолок
    /// «протухания» файла на диске; поднято до 5 с — частота полных записей при непрерывной
    /// нагрузке падает в пять раз, цена — окно потери при НЕштатной смерти процесса.
    /// При штатном завершении хук остановки хоста и <see cref="Dispose"/> вызывают
    /// <see cref="Flush"/>. Значение и отложенная запись без явной настройки проверены
    /// в TaskStoreWriteTests без ожидания пяти секунд.
    /// </summary>
    private static readonly TimeSpan DefaultSaveDebounce = TimeSpan.FromSeconds(5);
    private readonly TimeSpan _saveDebounce;

    /// <summary>
    /// Горячее окно: Done-задача живёт в tasks.json столько после завершения, потом уезжает
    /// в tasks-cold.json. Значение взято из замера 27.11 (аудит быстродействия): активные +
    /// Done за 14 дней ≈ 63 МБ против 208 МБ всего стора — обычный flush пишет только
    /// горячую часть. Граница half-open [0, окно): ровно окно — уже cold.
    /// </summary>
    private static readonly TimeSpan DefaultHotWindow = TimeSpan.FromDays(14);
    private readonly TimeSpan _hotWindow = DefaultHotWindow;
    // null — режим синхронной записи (Tasks:SaveDebounceMs <= 0)
    private readonly Timer? _saveTimer;
    // Отдельный короткий лок на «грязный» флаг: брать под ним _saveLock нельзя, обратный
    // порядок (сначала _saveLock, потом _dirtyLock) — единственный разрешённый.
    private readonly Lock _dirtyLock = new();
    private bool _dirty;
    private bool _timerArmed;
    private bool _disposed;

    // ─── учёт hot/cold (всегда под _saveLock) ─────────────────────────────────
    // Что лежит на диске сейчас: id горячего и холодного файлов отдельно. На этом
    // строится безопасность фаз (см. Flush): всё, что было на диске и уже не в hot,
    // обязано попасть в cold до перезаписи hot.
    private readonly HashSet<string> _writtenHotIds = new(StringComparer.Ordinal);
    private readonly HashSet<string> _writtenColdIds = new(StringComparer.Ordinal);
    // id, удалённые с момента последней успешной записи: не должны попасть в страховочный
    // cold — иначе следующая загрузка воскресит их из архива.
    private readonly HashSet<string> _deletedIds = new(StringComparer.Ordinal);
    // Момент снимка последней успешной записи cold: UpdatedAt cold-задачи больше него значит,
    // что содержимое архива менялось. Все методы, правящие cold-задачу (Done), UpdatedAt
    // двигают (Update, SetFeatureNote, SetHold/ClearHold); те, что не двигают
    // (MarkReminderSent, MarkExecutorNudged, MarkExecutorStaleAlerted), по своим фильтрам
    // берут только не-Done — а те всегда hot. Значит холодная задача меняется только путём,
    // который двигает UpdatedAt (на практике — Update/reopen): правка cold-записи без него
    // до диска не доезжает — ограничение зафиксировано тестом
    // (ColdБезДвиженияUpdatedAt_ПравкаНеДоезжаетДоДиска в TaskManagerReviewTailsTests,
    // хвост ревью X-1.7). MigrateOrders правит Order у любой записи и поднимает
    // _coldContentDirty сама.
    private DateTime _coldWrittenAtUtc;
    private bool _coldContentDirty;

    // ─── In-memory индекс (волна 2, T2) ────────────────────────────────────────
    // OwnerId/ProjectId/Status → id записей; Done — списком по CompletedAt. Индекс строится
    // один раз после union hot/cold (Load) и дальше ведётся только точечными мутациями
    // (InsertIndexed / MutateKey / SwapKey / DropKey): каждый снимок immutable, публикуется одним
    // write с новой Revision. Читатель берёт ОДИН снимок (Volatile.Read) и работает внутри
    // него — ревизии не смешиваются; неудачная мутация ничего не публикует (BuildNext
    // собирает новый снимок целиком до публикации). Новый ключ для свопa читается из записи
    // ПОД _indexLock, а не вычисляется до входа в неё: при гонке мутаций одной задачи порядок
    // публикаций не равен порядку записи полей, и наружу мог бы лечь ключ ранней мутации при
    // поздних полях (возврат ревью 0689f432) — см. SwapKey.
    // Индекс — только выборка кандидатов: прежние предикаты и сортировка остаются в
    // запросе (GetByOwner/GetByProject — тот же OrderBy, что был). Substring (q-поиск)
    // не индексируется: он и был линейным, линейным и остался.
    // ByStatus/DoneByCompletedAt прод-запросами пока не читаются: окно закрытых (doneDays)
    // — предикат над составной выборкой (MyTasksQuery + TasksController), а не выборка по ключу;
    // подключать его к Done-списку сейчас нечем по асимптотике (состав уже материализован).
    // Держатся как часть инварианта «ровно один статусный бакет» и проверяются дифференциальным
    // тестом (TaskManagerIndexTests) — не неиспользуемый запас, а проверяемая структура
    // (хвост ревью X-1.10).
    private TaskIndexSnapshot _index = TaskIndexSnapshot.Empty;
    private readonly Lock _indexLock = new();

    // ─── Ревизия содержимого стора (D2, кэш байтов индекса фич) ──────────────────────
    // Отдельная от TaskIndexSnapshot.Revision: та поднимает только своп индексного ключа, а
    // содержательные правки, ключа не касающиеся (Title, голос SetFeatureNote, удержание),
    // обязаны инвалидировать кэш ответа — иначе индекс отдаст старое тело под прежним ключом.
    // Точка подъёма — ScheduleSave: его зовёт каждая мутация стора (Create/Update/Delete/Mark*/…
    // — см. их тела). Лишняя инвалидация на no-op правке допустима (счётчик растёт и при
    // неизменном теле), пропуск содержательной — нет. Прямых присваиваний полей TaskItem вне
    // методов стора в продкоде нет (проверено поиском по backend, кроме .Tests) — мутация
    // возможна только через API TaskManager, поэтому точка одна.
    private long _contentRevision;

    /// <summary>Ревизия содержимого: читается ДО построения ответа и перепроверяется ПОСЛЕ
    /// (публикация без гонки, TasksController.GetFeaturesIndex).</summary>
    public long ContentRevision => Volatile.Read(ref _contentRevision);

    private readonly IProjectEventLogService? _events;
    private readonly ITaskNotificationDispatcher? _notif;
    // Узкий шов чтения персоны по id (Core): Tasks нужно только имя для лога
    // проактивного уведомления о спавне следующего экземпляра регулярной задачи.
    // Полный PersonaManager ради одного `GetByIdInternal` — overkill.
    private readonly IPersonaLookup? _personas;
    // Стор шаблонов процесса фичи (слепок этапа в Create); null — легаси без шаблонов.
    private readonly WorkflowTemplateStore? _workflows;
    // Узкий шов проверки фич-флага владельца (Core → реализация Main): Tasks нужен ровно один
    // признак — включено ли авто-подтверждение маршрута у владельца фичи
    // (feature-workflow-auto-confirm, разрез 6c51a42a). Единственная точка чтения этой оси —
    // WorkflowAutoConfirmEnabled ниже: рекомендатель и авто-путь спрашивают её здесь, а не держат
    // свой экземпляр гейта. null — шва нет: считаем ось ВЫКЛЮЧЕННОЙ (прежнее поведение), отсутствие
    // гейта не включает новую ось молча.
    private readonly IFeatureFlagGate? _flags;
    // Журнал событий фичи (волна 3, Б8b): append-only JSONL. Запись переходов задач
    // фичи (старт/остановка/ожидание/статус/вердикт/снятие) — см. WriteJournalTransitions.
    // Опциональный: тесты без журнала (null) пишут в воздух. Та же вертикаль (Tasks.Journal),
    // новых швов на другие вертикали нет.
    private readonly FeatureJournalStore? _journal;
    // Логгер для страховки записи журнала: хранилище глотает свои ошибки, но сбой
    // не должен ронять мутацию задачи — логируем и идём дальше.
    private readonly ILogger<TaskManager>? _log;

    // Единственный путь в Done (UI/MCP/планировщик — всё через Update). Подписчик —
    // TaskExecutionService.TryDeliverCompletionAsync (join сигналов R/D, см. CompletionDelivered).
    public event Action<TaskItem>? TaskCompleted;

    // Задача удалена (по id либо вместе с проектом): подписчик освобождает занятые под неё ресурсы
    public event Action<TaskItem>? TaskDeleted;

    // Предгейт шага дал второй красный подряд по той же причине (NC-P1b): подписчик докладывает
    // постановщику. Текст — готовый, с выводом гейта
    public event Action<TaskItem, string>? PregateEscalated;

    // Маршрут фичи durable записан (B3 «Персоны заводят фичи сами», продолжение): знак
    // подписчику продолжения (FeatureStartContinuationService, Composition) — после удачной
    // записи и Flush, вне _workflowLock. Это НЕ доставка и не выбор: здесь только «маршрут
    // есть, можно будить чат accepted-операции». Срабатывает на любом успешном подтверждении
    // (ручном и авто): повторные решения держит CAS подписчика (FeatureStartStore
    // RouteContinuation), а не число сигналов. Отдельного события для авто-пути нет.
    public event Action<TaskItem>? WorkflowRouteRecorded;

    // Авто-выбор маршрута записан вместе с его pending-отчётом (B1, разрез 6c51a42a §3): знак для
    // подписчика доставки (FeatureWorkflowReportService, B2). Это НЕ доставка: карточку пишет
    // подписчик после записи в историю чата; здесь — только «есть что доставить». Без сигнала
    // отчёт всё равно остаётся в сторе и поднимается при старте подписчика.
    public event Action<TaskItem>? WorkflowReportPending;

    public TaskManager(IConfiguration config, IProjectEventLogService? events = null,
        ITaskNotificationDispatcher? notif = null, IPersonaLookup? personas = null,
        FeatureJournalStore? journal = null, ILogger<TaskManager>? log = null,
        WorkflowTemplateStore? workflows = null, IFeatureFlagGate? flags = null)
    {
        _workflows = workflows;
        _events = events;
        _notif = notif;
        _personas = personas;
        _journal = journal;
        _log = log;
        _flags = flags;
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))!;
        _storePath = Path.Combine(dataDir, "tasks.json");
        _coldStorePath = Path.Combine(dataDir, "tasks-cold.json");
        _saveDebounce = int.TryParse(config["Tasks:SaveDebounceMs"], out var ms)
            ? TimeSpan.FromMilliseconds(ms)
            : DefaultSaveDebounce;
        // Таймер одноразовый: заводится в Infinite и взводится каждый раз вручную из
        // ScheduleSave — периодический тик впустую будил бы процесс при простое.
        if (_saveDebounce > TimeSpan.Zero)
            _saveTimer = new Timer(_ => OnSaveTimer(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        Load();
        // Раньше здесь конструктор ставил СТАТИЧЕСКИЕ резолверы Session (ParentSessionId/TaskDone).
        // Снят: вычисляемые «связи» сессии теперь считает SessionTaskLinks (Core) поверх
        // ITaskLookup (адаптер в Program.cs), и спин-модель Session больше не зависит от
        // вертикали Tasks.
    }

    // Запись в проектный лог (только для задач с projectId — личные в лог не попадают).
    // Actor — персона-исполнитель (по id, фронт резолвит в подпись) либо «user»/«system».
    private void LogTask(TaskItem task, string type, string summary) =>
        _events?.Append(task.ProjectId ?? "", task.OwnerId ?? "", type, task.PersonaId ?? "user", summary, task.Id);

    // ─── Журнал событий фичи (волна 3, Б8b) ─────────────────────────────────────
    // Снимок 6 полей задачи, которые пишут события в журнал фичи. Сравнивается ДО/ПОСЛЕ
    // мутации: событие пишется ТОЛЬКО при смене значения (идемпотентность).
    private struct TaskTransition
    {
        public DateTime? ClaudeStartedAt;
        public DateTime? ExecutorStoppedAt;
        public string? ExecutorStopReason;
        public DateTime? AwaitingHumanSince;
        public string? AwaitingHumanReason;
        public DateTime? DeviceWaitSince;
        public TaskItemStatus Status;
        public string? Verdict;
        public DateTime? DroppedByHumanAt;
    }

    // Снимок текущего состояния 6 полей задачи.
    private static TaskTransition Capture(TaskItem t) => new()
    {
        ClaudeStartedAt = t.ClaudeStartedAt,
        ExecutorStoppedAt = t.ExecutorStoppedAt,
        ExecutorStopReason = t.ExecutorStopReason,
        AwaitingHumanSince = t.AwaitingHumanSince,
        AwaitingHumanReason = t.AwaitingHumanReason,
        DeviceWaitSince = t.DeviceWaitSince,
        Status = t.Status,
        Verdict = t.Verification?.Verdict,
        DroppedByHumanAt = t.DroppedByHumanAt,
    };

    // Сравнивает 6 полей задачи ДО (before) и ПОСЛЕ (текущее состояние task) мутации и
    // пишет в журнал фичи события для каждого изменившегося поля. Время события — значение
    // самого поля (started/stopped/waiting/dropped); у снятий (stop_cleared/waiting_cleared)
    // и у status/verdict — момент мутации (DateTime.UtcNow). Задача без фичи не пишется.
    // Сбой записи не роняет мутацию (AppendJournal).
    private void WriteJournalTransitions(TaskItem task, TaskTransition before,
        string? answerText = null, string? answerBy = null)
    {
        // featureId: у эпика (Role=feature) — его собственный id, у дочерней — FeatureId.
        var featureId = task.Role == TaskRoles.Feature ? task.Id : task.FeatureId;
        if (featureId is null) return;
        var ownerId = task.OwnerId ?? "";
        var now = DateTime.UtcNow;

        // started: ClaudeStartedAt задан (смена значения).
        if (before.ClaudeStartedAt != task.ClaudeStartedAt && task.ClaudeStartedAt is not null)
            AppendJournal(ownerId, featureId, new FeatureJournalEntry
            {
                At = task.ClaudeStartedAt.Value,
                Kind = "started",
                TaskId = task.Id,
                StartedAt = task.ClaudeStartedAt,
            });

        // stopped / stop_cleared: ExecutorStoppedAt задан или снят.
        if (before.ExecutorStoppedAt != task.ExecutorStoppedAt)
        {
            if (task.ExecutorStoppedAt is not null)
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = task.ExecutorStoppedAt.Value,
                    Kind = "stopped",
                    TaskId = task.Id,
                    Reason = task.ExecutorStopReason,
                });
            else
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = now,
                    Kind = "stop_cleared",
                    TaskId = task.Id,
                });
        }

        // stop_expired: причина стопа меняется на терминальную БЕЗ движения метки стопа
        // (W4-HOLD-J, R-HOLD-J п.4, контракт §1 :278): момент тот же — таймлайн этот вид
        // не читает, двойного счёта ошибки нет; причина в журнале обязана быть. Единственный
        // мутатор, меняющий причину без движения метки, — MarkExecutorStopExpired
        // (feature_held → feature_held_expired).
        if (before.ExecutorStoppedAt == task.ExecutorStoppedAt && task.ExecutorStoppedAt is not null
            && before.ExecutorStopReason != task.ExecutorStopReason)
            AppendJournal(ownerId, featureId, new FeatureJournalEntry
            {
                At = now,
                Kind = "stop_expired",
                TaskId = task.Id,
                Reason = task.ExecutorStopReason,
            });

        // waiting / waiting_cleared: AwaitingHumanSince задан или снят.
        if (before.AwaitingHumanSince != task.AwaitingHumanSince)
        {
            if (task.AwaitingHumanSince is not null)
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = task.AwaitingHumanSince.Value,
                    Kind = "waiting",
                    TaskId = task.Id,
                    Reason = task.AwaitingHumanReason,
                });
            else
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = now,
                    Kind = "waiting_cleared",
                    TaskId = task.Id,
                    // Ответ человека через экран этапа: текст и автор едут в самой записи снятия
                    Reason = answerText,
                    By = answerBy,
                });
        }

        // device_wait / device_wait_cleared: DeviceWaitSince задан или снят (ожидание
        // устройства локального проекта — «простой» для timeline, рекомендация Александра).
        if (before.DeviceWaitSince != task.DeviceWaitSince)
        {
            if (task.DeviceWaitSince is not null)
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = task.DeviceWaitSince.Value,
                    Kind = "device_wait",
                    TaskId = task.Id,
                    Reason = task.DeviceWaitReason,
                });
            else
                AppendJournal(ownerId, featureId, new FeatureJournalEntry
                {
                    At = now,
                    Kind = "device_wait_cleared",
                    TaskId = task.Id,
                });
        }

        // status: смена статуса (from/to).
        if (before.Status != task.Status)
            AppendJournal(ownerId, featureId, new FeatureJournalEntry
            {
                At = now,
                Kind = "status",
                TaskId = task.Id,
                From = before.Status.ToString(),
                To = task.Status.ToString(),
            });

        // verdict: смена вердикта. Origin — тот же признак, что на задаче (merge_tail бывает только
        // у снятия закрытого хвоста кнопкой мержа): журнал и задача об одном решении молчать не
        // могут, иначе «смержено без ревью» в журнале не отличить от снятого по существу (§8.3).
        if (before.Verdict != task.Verification?.Verdict)
            AppendJournal(ownerId, featureId, new FeatureJournalEntry
            {
                At = now,
                Kind = "verdict",
                TaskId = task.Id,
                Verdict = task.Verification?.Verdict,
                Origin = task.Verification?.Origin,
            });

        // dropped: DroppedByHumanAt задан (снятие человеком).
        if (before.DroppedByHumanAt != task.DroppedByHumanAt && task.DroppedByHumanAt is not null)
            AppendJournal(ownerId, featureId, new FeatureJournalEntry
            {
                At = task.DroppedByHumanAt.Value,
                Kind = "dropped",
                TaskId = task.Id,
            });
    }

    // Запись в журнал фичи со страховкой: хранилище глотает свои ошибки, но сбой не
    // должен ронять мутацию задачи — логируем и идём дальше.
    private void AppendJournal(string ownerId, string featureId, FeatureJournalEntry entry)
    {
        if (_journal is null) return;
        try
        {
            _journal.Append(ownerId, featureId, entry);
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Журнал фичи: не удалось записать {Kind} для {Feature}", entry.Kind, featureId);
        }
    }

    // Публичная запись в журнал фичи по задаче (Ф1 orchestrator-guard): обёртка над AppendJournal
    // с той же страховкой — сбой не роняет вызывающий путь (журнал пишется из фоновых путей
    // доставки доклада, где исключение отменило бы сам доклад). Пишет ТОЛЬКО для дочерней
    // задачи фичи: у задачи без FeatureId журнала по «задаче» нет, эпик исключён — его журнал
    // живёт по id эпика и пишется мутациями самого эпика (WriteJournalTransitions).
    public void AppendDelegatorReportJournal(TaskItem task, string kind, string? reason = null, string? sessionId = null)
    {
        if (task.FeatureId is null || task.Role == TaskRoles.Feature) return;
        AppendJournal(task.OwnerId ?? "", task.FeatureId, new FeatureJournalEntry
        {
            At = DateTime.UtcNow,
            Kind = kind,
            TaskId = task.Id,
            Reason = reason,
            SessionId = sessionId,
        });
    }

    // След доставки подсказки оркестратору после доклада (фича 446f75cc, пилот A/B): запись
    // report_hint — TaskId, этап (поле Stage), источник outcome/stage/base/stale (поле Reason),
    // ключ исхода (поле HintOutcome), длина текста подсказки (поле HintLength). Kind НЕ входит
    // в DelegatorReactionSubscriber.ActivityKinds: запись — не действие фичи, след молчания
    // report_silent она не гасит и продвижение не считает.
    // Доработка 52f0bb64 (вердикт 5f6615c0): featureId/stageId/source передаёт вызывающий —
    // захвачены при сборке блока ДО await отправки. Журнал не перечитывает состояние задачи:
    // конкурентный tasks_update в окне отправки (сброс FeatureId, смена эпика) не должен ни
    // молча терять запись доставленной подсказки (недоучёт A/B), ни писать Reason,
    // противоречащий доставленному тексту. То же и для исхода (контракт v1 §7): outcome —
    // Замороженный ключ из ReportHint.Outcome, вычисленный при сборке; из задачи при записи
    // он не перечитывается.
    public void AppendReportHintJournal(TaskItem task, string featureId, string? stageId,
        string source, int length, string? outcome = null)
    {
        if (task.Role == TaskRoles.Feature) return;
        AppendJournal(task.OwnerId ?? "", featureId, new FeatureJournalEntry
        {
            At = DateTime.UtcNow,
            Kind = "report_hint",
            TaskId = task.Id,
            Stage = stageId,
            Reason = source,
            HintLength = length,
            HintOutcome = outcome,
        });
    }

    // Каскад: файл журнала фичи удаляется ТОЛЬКО вместе с её ЭПИКОМ (Role=feature,
    // ключ — id самого эпика). У дочерней задачи (шаг/ревью/консультация) эпик жив,
    // поэтому её журнал НЕ сносится — иначе удаление ЛЮБОГО шага стирало бы всю историю
    // фичи (critical: журнал — невосстановимая история). DeleteByProject наследует:
    // сносятся журналы эпиков удаляемого проекта, а эпик, живущий в другом проекте
    // (не в removed), не затрагивается.
    private void DeleteJournalFor(TaskItem task)
    {
        if (_journal is null) return;
        if (task.Role != TaskRoles.Feature) return;
        var featureId = task.Id;
        try
        {
            _journal.Delete(task.OwnerId ?? "", featureId);
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "Журнал фичи: не удалось удалить {Feature}", featureId);
        }
    }

    public TaskItem? GetById(string id) => _tasks.GetValueOrDefault(id);

    // Задача, к которой привязана сессия (Claude-исполнитель)
    public TaskItem? GetBySession(string sessionId) =>
        _tasks.Values.FirstOrDefault(t => t.LinkedSessionId == sessionId);

    // Задачи, делегированные из указанного чата-постановщика и ещё ждущие своего исполнителя:
    // координатор в цикле «до готово» уходит в фазу waiting, пока такие задачи не закроются.
    // Условия «живая» — без терминальных состояний, без уже доставленного доклада и без
    // остановки исполнителя: см. комментарий у TaskExecutionService.HasLiveDelegatedTask,
    // который фильтрует по тому же набору. Здесь отдаём ВСЕ задачи чата — фильтр на стороне
    // вызывающего, чтобы один линейный проход по стору остался здесь.
    // virtual — тестовый шов гонки серии пробуждений (оракул снимка продвижения
    // держится до коммита списания): тот же приём, что у GetAll ниже.
    public virtual IReadOnlyCollection<TaskItem> GetBySourceSession(string sourceSessionId) =>
        _tasks.Values.Where(t => t.SourceSessionId == sourceSessionId).ToList();

    // Все задачи всех владельцев — для фоновых сверок (пинок простоя локальных исполнителей).
    public virtual IReadOnlyList<TaskItem> GetAll() => _tasks.Values.ToList();

    // Задачи владельца — из owner-индекса (T2): прежний набор без полного скана чужих
    // владельцев. Сортировка прежняя; к ней добавлен tiebreaker по id: порядок равных
    // (DueDate, CreatedAt) был порядком обхода ConcurrentDictionary — неопределённым;
    // через индекс он детерминирован, и тесты «тот же порядок» становятся проверяемыми.
    public IReadOnlyCollection<TaskItem> GetByOwner(string userId) =>
        OwnerTasks(userId)
            .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ThenBy(t => t.Id).ToList();

    public IReadOnlyCollection<TaskItem> GetByProject(string projectId) =>
        ProjectTasks(projectId)
            .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ThenBy(t => t.Id).ToList();

    // Задачи ВЛАДЕЛЬЦА, промоутнутые из чекбоксов конкретной заметки.
    // Фильтр по ownerId обязателен: id заметки личного vault владельца не содержит —
    // это base64 от «personal|{относительный путь}», поэтому у двух пользователей
    // заметка по одному пути (например дневник Journal/{дата}.md) даёт побайтово
    // одинаковый noteId. Без фильтра чужой пользователь читал и правил бы задачи
    // соседа через ручки заметок.
    public IReadOnlyCollection<TaskItem> GetBySourceNote(string ownerId, string noteId) =>
        OwnerTasks(ownerId).Where(t => t.SourceNoteId == noteId).ToList();

    // allowServerRoles (доработка P2-1 пункт 4): серверный путь — разрешает серверные роли
    // (TaskRoles.ServerOnly, interview). Внешние двери (MCP/REST Create) его не передают:
    // валидатор отклоняет interview (роли нет в TaskRoles.All), enum MCP не расширен. Сервер
    // заводит interview-задачу сам (RecordInterviewStart, P2-2) — внутренний путь при этом
    // по-прежнему валидируемый (ValidateFeatureFields с расширенным набором AllInternal).
    public TaskItem Create(string? projectId, string ownerId, CreateTaskRequest req,
        BoardColumn? targetColumn = null, bool allowServerRoles = false) =>
        CreateInternal(projectId, ownerId, req, targetColumn, allowServerRoles, resultVersion: null,
            staffPlanWriter: false);

    // resultVersion (доработка P2-3, M-1): версия результата проставляется ДО первой записи
    // стора — Create сам запланировал запись (ScheduleSave в конце), а при SaveDebounceMs=0
    // записывает синхронно, поэтому простановка версии после возврата оставляла бы первую
    // запись на диске без версии. Внешние двери её не передают (нового поля на CreateTaskRequest
    // нет) — внутреннее окно передаёт только RecordStaffPlan, писатель артефакта плана.
    //
    // staffPlanWriter (P2-4): внутренний флаг единственного писателя plan-задачи штаб-фичи.
    // Публичная дверь Create его не передаёт (fail-closed): гейт ValidateFeatureFields по нему
    // не срабатывает только у RecordStaffPlan. Метод private — снаружи путь не выставить.
    private TaskItem CreateInternal(string? projectId, string ownerId, CreateTaskRequest req,
        BoardColumn? targetColumn, bool allowServerRoles, int? resultVersion,
        bool staffPlanWriter = false)
    {
        // Клиентский id (офлайн-создание) с идемпотентностью: повтор POST с тем же id
        // при потерянном ack возвращает существующую задачу — без дубля. Если id занят
        // другим владельцем — игнорируем присланный, генерируем новый.
        var id = string.IsNullOrEmpty(req.Id) ? Guid.NewGuid().ToString() : req.Id;
        if (_tasks.TryGetValue(id, out var dup))
        {
            if (dup.OwnerId == ownerId) return dup;
            id = Guid.NewGuid().ToString();
        }

        // Персона-исполнитель: assignee=Claude выставляется автоматом, если модель забыла
        var hasPersona = !string.IsNullOrEmpty(req.PersonaId);
        var task = new TaskItem
        {
            Id = id,
            ProjectId = projectId,
            OwnerId = ownerId,
            Title = req.Title,
            Description = req.Description ?? "",
            Status = req.Status ?? TaskItemStatus.Todo,
            ColumnId = string.IsNullOrEmpty(req.ColumnId) ? null : req.ColumnId,
            Priority = req.Priority ?? TaskItemPriority.Medium,
            DueDate = string.IsNullOrEmpty(req.DueDate) ? null : req.DueDate,
            DueTime = string.IsNullOrEmpty(req.DueTime) ? null : req.DueTime,
            ReminderMinutes = req.ReminderMinutes is < 0 ? null : req.ReminderMinutes,
            Recurrence = req.Recurrence is { Type: not TaskRecurrenceType.None } ? req.Recurrence : null,
            // personaId подразумевает исполнителя Claude — нормализуем, если модель передала не то
            Assignee = hasPersona ? TaskItemAssignee.Claude : (req.Assignee ?? TaskItemAssignee.Me),
            LinkedSessionId = req.LinkedSessionId,
            PersonaId = hasPersona ? req.PersonaId : null,
            // Не передано — дефолт 1440 (сутки); отрицательное — бессрочно; N>=0 — TTL
            ExecutionExpiresAfterMinutes = req.ExecutionExpiresAfterMinutes switch
            {
                null => 1440,
                < 0 => null,
                _ => req.ExecutionExpiresAfterMinutes,
            },
            // Уровень модели исполнителя: мусор и пустая строка — «не задан» (валидация — в контроллере)
            ModelTier = ModelTiers.TryParse(req.ModelTier, out var tier) ? tier : null,
            // Дерево исполнителя: пустое значение = «не задано» (нормализация — ниже)
            WorktreePath = Trimmed(req.WorktreePath),
            WorktreeBranch = Trimmed(req.WorktreeBranch),
            ResultMarkdown = req.ResultMarkdown,
            LinkedFiles = req.LinkedFiles ?? [],
            Subtasks = req.Subtasks?.Select(s => new TaskSubtask { Title = s.Title }).ToList() ?? [],
            Labels = req.Labels ?? [],
            SourceNoteId = req.SourceNoteId,
            SourceNoteLine = req.SourceNoteLine,
            CreatedByPersonaId = string.IsNullOrEmpty(req.CreatedByPersonaId) ? null : req.CreatedByPersonaId,
            SourceSessionId = string.IsNullOrEmpty(req.SourceSessionId) ? null : req.SourceSessionId,
            // Кто поставил задачу (S2b-1, доработка): явный признак req.CreatedByHuman — его
            // проставляют только человеческие пути (UI/API в TasksController). Fail-closed:
            // любой серверный/агентский путь — null; происхождение НЕ выводится из отсутствия
            // маркеров (CreatedByPersonaId/SourceSessionId): серверный вызов без маркеров
            // (merge-задача TasksController, сборка архитектора ArchitectureAgentLauncherAdapter)
            // неотличим от человеческого и автора не получает.
            // Автор — явный актор, когда он назван (F2-T1): в общем проекте запись лежит под
            // арендатором (OwnerId — ключ хранилищ, перенос на арендатора в Update), а поставил её
            // участник с правом WriteContent, поэтому автор не совпадает с владельцем записи.
            // Актор не назван — человеческий путь: создающий человек и есть владелец записи
            // (прежнее поведение, личных и своих проектов).
            CreatedByUserId = string.IsNullOrWhiteSpace(req.CreatedByActorUserId)
                ? (req.CreatedByHuman ? ownerId : null)
                : req.CreatedByActorUserId.Trim(),
            ReportToSessionId = string.IsNullOrEmpty(req.ReportToSessionId) ? null : req.ReportToSessionId,
            DelegationDepth = ComputeDelegationDepth(req.SourceSessionId),
            Order = NextOrder(ownerId),
            // Создаём задачу сразу готовой (редко) — фиксируем момент завершения
            CompletedAt = req.Status == TaskItemStatus.Done ? DateTime.UtcNow : null,
            Kind = req.Kind ?? TaskKind.Task,
            Repro = req.Repro,
            // Фича (режим «Исполнение фичи»): разметка, пустая строка = «не задано»
            FeatureId = Trimmed(req.FeatureId),
            Role = Trimmed(req.Role),
            StepRef = Trimmed(req.StepRef),
            Lane = Trimmed(req.Lane),
            ReviewOf = req.ReviewOf,
            PlanSteps = NormalizePlanStepsForRole(NormalizePlanSteps(req.PlanSteps), Trimmed(req.Role)),
            AwaitingHumanSince = req.AwaitingHumanSince,
            AwaitingHumanReason = Trimmed(req.AwaitingHumanReason),
            Verification = req.Verification,
            Acceptance = AcceptanceRules.Normalize(req.Acceptance),
        };
        // Серия регулярной задачи начинается с её первого экземпляра
        if (task.Recurrence is not null) task.SeriesId = task.Id;

        // Наследование featureId: если задачу создаёт чат-исполнитель задачи-фичи
        // (тот же поиск родителя, что ComputeDelegationDepth), а featureId не задан
        // явно — привязываем к эпике. Role=feature у родителя — обязательное условие,
        // иначе контекст ложный (см. FindOwningFeature).
        if (task.FeatureId is null)
        {
            var owning = FindOwningFeature(req.SourceSessionId, null, ownerId);
            if (owning is not null)
                task.FeatureId = owning.Id;
        }

        // Тело создания (от роли дефекта до вставки в словарь) — в локальной функции: для
        // role=final весь отрезок «чтение эпика → вставка» идёт под замком эпика
        // (разрез «требования фичи и сходимость» §Конкурентность): параллельная правка R
        // эпика либо случится до (финал получит новые R), либо после (синхронизация
        // настигает уже созданный финал). Без замка финал мог бы навсегда остаться
        // со старым R: синхронизация перечислила открытых финалов раньше вставки.
        // Локальная функция захватывает контекст создания (req/ownerId/колонка/флаги).
        TaskItem CreateBody()
        {
            // Автокритерии финала (§1): копия требований эпика (id совпадают, Covers=[id])
            // + ручной список (дополняет, не заменяет). Собираются ДО EnsureClosable —
            // гейт закрытия видит полный набор: закрыть сразу финал без свидетельств по R
            // нельзя. Эпик не найден / чужого владельца — сборка пропускается: отказ
            // выдаст ValidateFeatureFields своим текстом.
            if (task.Role == TaskRoles.Final && task.FeatureId is { } finalEpicId
                && GetById(finalEpicId) is { } finalEpic && finalEpic.OwnerId == ownerId)
                task.Acceptance = AcceptanceRules.AssembleFinal(finalEpic.Acceptance, task.Acceptance);
            // Covers (трассировка §1): все ссылки сверяются с эпиком задачи — неизвестный
            // или чужой R отказ (fail-closed), до вставки в словарь.
            ValidateCovers(task.Acceptance, task.FeatureId, ownerId);

            // Дефект внутри фичи: роль qa (агент, заводящий баг, сам не знает, что он
            // в фиче — сервер ставит роль, чтобы FeatureProjector не потерял дефект).
            if (task.Role is null && task.FeatureId is not null && task.Kind == TaskKind.Defect)
                task.Role = TaskRoles.Qa;

            // Инвариант: исполнитель-персона подразумевает исполнение силами Claude
            NormalizePersonaAssignee(task);
            NormalizeWorktree(task);
            // Дефект: нельзя создать сразу в Done (по статусу или по целевой колонке),
            // нельзя попасть в review-колонку без шагов воспроизведения (DefectRules; no-op
            // для обычных задач). Бросает до вставки в словарь — при отказе состояние
            // менеджера не меняется. Гейт EnsureReproOnReview смотрит на targetColumn.Role,
            // review-признак резолвится вызывающей стороной (BoardColumnHelper.IsReview).
            DefectRules.EnsureNotClosedAtCreate(task, targetColumn);
            DefectRules.EnsureReproOnReview(task, targetColumn);
            // Критерии приёмки: создать сразу закрытой задачу с критериями нельзя — свидетельств ещё нет
            if (task.Status == TaskItemStatus.Done || targetColumn is { Category: TaskItemStatus.Done })
                AcceptanceRules.EnsureClosable(task.Acceptance, task.Evidence);
            // Фича: fail-closed валидация featureId/role/verdict/reviewOf/planSteps (до вставки в
            // словарь, чтобы при отказе состояние менеджера не изменилось). При создании связь
            // доработки с ревью (enforceReworkReviewOf) проверяется всегда.
            ValidateFeatureFields(task.FeatureId, task.Role, task.Verification?.Verdict,
                task.ReviewOf, task.PersonaId, ownerId,
                planSteps: task.PlanSteps, enforceReworkReviewOf: true,
                allowServerRoles: allowServerRoles,
                staffPlanWriter: staffPlanWriter, planStepsWritten: task.PlanSteps is not null);
            // Маршрут эпика: этап, снятый маршрутом, → отказ; слепок этапа и предзаполнение personaId.
            if (task.PlanSteps is not null) EnsurePlanStepsInRoute(task.FeatureId, task.PlanSteps);
            ApplyWorkflowStage(task, explicitRole: Trimmed(req.Role), explicitStageId: Trimmed(req.StageId));
            EnsureReturnReason(task.Verification);
            // Origin из тела не принимается (§8.4): та же единственная точка нормализации, что у
            // ReturnReason; дальше по методу идут валидаторы и самоснятие — они видят чистый вердикт.
            StripOriginFromBody(task.Verification);
            // Инвариант (шов Александра 63a69b77 п.1, замечание 7): вердикт и исход дефекта — только
            // у закрытой задачи, по образцу Update (при уходе из Done обнуляются и они, и CompletedAt).
            // Без этого незакрытая задача получила бы вердикт, и опора «без CompletedAt остаются только
            // идущие витки» (FeatureStepAccounting, порядок витков) перестала бы быть правдой.
            if (task.Status != TaskItemStatus.Done)
            {
                task.Verification = null;
                task.Outcome = null;
            }
            // B1: поиск, рождённый закрытым (BornDone), вердикта-суждения не несёт: явный отказ
            // ДО вставки в словарь (та же единственная точка, что у UpdateCore; поправка 13.12 п.3 —
            // accepted молча не нормализуем). Слепок этапа уже выставлен (ApplyWorkflowStage выше).
            SearchReviewPair.EnsureNoJudgmentVerdict(task, task.Verification);
            // Самоснятие при рождении (§8.4 путь 5): тот же гард, что в Update. Вердикт живёт только
            // у рождённой закрытой задачи (обнулён выше) — гард смотрит на оставленный вердикт.
            // Исполнитель здесь — создатель, назначивший задачу себе (task.PersonaId == CreatedByPersonaId):
            // иного признака исполнителя в момент создания нет. Человек (CreatedByHuman) — свободно.
            EnsureSelfWithdrawalAllowed(task.Role, task.Verification,
                isAgentCall: !req.CreatedByHuman,
                callerIsExecutor: task.PersonaId is not null && task.PersonaId == req.CreatedByPersonaId);
            // Версия результата — до вставки и до ScheduleSave ниже (доработка P2-3, M-1):
            // первая запись стора уже содержит версию, повтор после рестарта находит
            // артефакт с версией, а не без неё.
            if (resultVersion is { } rv) task.ResultVersion = rv;
            InsertWithPlanReplacement(task, ownerId);
            return task;
        }

        if (task.Role == TaskRoles.Final && task.FeatureId is { } finalCreateLockId)
        {
            // Создание финала сериализовано с правками R его эпика (см. комментарий выше).
            lock (FeatureRequirementLock(finalCreateLockId)) CreateBody();
        }
        else
        {
            CreateBody();
        }
        // created: эпик фичи — первая запись её журнала (журнал точный, только если
        // начинается с created; дочерние задачи фичи created не пишут).
        if (task.Role == TaskRoles.Feature)
        {
            // Маркер режима маршрута (M1): фича, рождённая при подключённом сторе с непустым
            // каталогом, обязана подтвердить маршрут до запуска своих шагов. При пустом каталогe
            // маркера нет: подтвердить нечем, и фича осталась бы заперта навсегда.
            task.RouteRequired = RouteRequiredFor(task.ProjectId);
            AppendJournal(task.OwnerId ?? "", task.Id, new FeatureJournalEntry
            {
                At = task.CreatedAt,
                Kind = "created",
                TaskId = task.Id,
            });
        }
        // Переходы: начальные значения полей (свежая задача → before = дефолт Todo).
        WriteJournalTransitions(task, new TaskTransition { Status = TaskItemStatus.Todo });
        ScheduleSave();
        LogTask(task, ProjectEventTypes.TaskCreated, $"Создана задача «{task.Title}»");
        return task;
    }

    // ─── P2-3: артефакт плана штаб-фичи (RecordStaffPlan) ─────────────────────────────

    // Маркер версии плана штаб-фичи в описании задачи (образец — <!-- ccs-feature-start:…,
    // <!-- ccs-interview:... -->): ключ идемпотентности живёт в СТОРЕ ЗАДАЧ — переживает
    // рестарт сервера, в памяти ничего не хранится. Один артефакт на версию: planId + version.
    public const string StaffPlanMarkerPrefix = "<!-- ccs-team-plan:";

    internal static string StaffPlanMarker(string planId, int version) =>
        $"{StaffPlanMarkerPrefix}{planId}:v{version} -->";

    // Замок артефакта плана штаб-фичи (P2-3, образец — _interviewLock «замок задач P2-2»):
    // поиск маркера и вставка идут под ним, иначе два одновременных RecordStaffPlan с одним
    // маркером оба увидят «артефакта нет» и создадут дубль (мутация «поиск маркера вне замка»
    // краснеет гоночным тестом). Ключ — маркер, а не экземпляр плана.
    private readonly Lock _staffPlanLock = new();

    // Тестовый шов атомарности (образец — InterviewStartInterleaveHook): внутри _staffPlanLock,
    // ПОСЛЕ поиска маркера и ДО вставки. Другой вызов не может встать между поиском и вставкой —
    // он ждёт этот же замок.
    internal Action? StaffPlanInterleaveHook { get; set; }

    // Разбор маркера описания: (plan.Id, Version). null — маркера нет или не разобрать.
    // plan.Id — GUID и «:v» не содержит, поэтому разделитель ищется ПОСЛЕДНИМ.
    private static (string PlanId, int Version)? ParseStaffPlanMarker(string? description)
    {
        if (description is null) return null;
        var start = description.IndexOf(StaffPlanMarkerPrefix, StringComparison.Ordinal);
        if (start < 0) return null;
        var body = description.Substring(start + StaffPlanMarkerPrefix.Length);
        var end = body.IndexOf(" -->", StringComparison.Ordinal);
        if (end < 0) return null;
        var inner = body.Substring(0, end);
        var vSep = inner.LastIndexOf(":v", StringComparison.Ordinal);
        if (vSep <= 0 || !int.TryParse(inner.Substring(vSep + 2), out var version)) return null;
        return (inner.Substring(0, vSep), version);
    }

    // Задача — артефакт какой-либо версии плана штаб-фичи (role=plan с маркером в описании)
    private static bool IsStaffPlanArtifact(TaskItem task) =>
        task.Role == TaskRoles.Plan
        && task.Description?.Contains(StaffPlanMarkerPrefix, StringComparison.Ordinal) == true;

    // S-DL: задача — артефакт интерактивного этапа фичи (interview/plan/design): под неё
    // публикуется карточка результата этапа (stage_result) и страница фичи несёт версию и
    // решение. Штабной артефакт плана (маркер в описании) ИСКЛЮЧЁН: его карточка —
    // TeamPlanMessage (пункт 6 разреза S-DL), stage_result у него не заводится.
    public static bool IsStageArtifact(TaskItem task) =>
        task.FeatureId is not null
        && task.Role is TaskRoles.Interview or TaskRoles.Plan or TaskRoles.Design
        && !IsStaffPlanArtifact(task);

    // S-BND: правило показа карточки результата этапа (Show=on) — единый резолвер
    // StageGates (записи без поля — дефолт true). У эпика без маршрута (легаси) Show
    // считается включённым. Чистая функция: замков и версий нет — id карточки и upsert
    // остаются на вызывающих. Шов для root-слоя: TaskExecutionService и FeatureWatchService
    // не ссылаются на StageGates напрямую (граница root→Tasks).
    public static bool IsStageResultShown(TaskItem? epic, TaskItem task)
    {
        if (task.FeatureId is null) return false;
        if (epic?.Workflow is not { } workflow) return true;
        var gates = StageGates.For(workflow, task.Stage?.StageId ?? "", staff: false);
        return gates is not { Show: false };
    }

    // S-BND: пути макетов карточки результата этапа — шов root-слоя к FeatureProjector
    // (проекция read-only, состав и порядок путей не меняются).
    public static List<string> StageResultMockupPaths(TaskItem task) => FeatureProjector.MockupPaths(task);

    // Артефакт плана штаб-фичи (P2-3, F2): role=plan, Status=Done, PlanSteps из ВСЕХ под-задач
    // этой версии (StepRef=subtask.Id, Title=subtask.Title; Lane не задаётся — у под-задачи
    // линии нет). Создаётся ДО step-задач (порядок контракта: план → шаги). Единственный писатель
    // артефакта плана штаб-фичи: волна (TeamWaveService.StartWaveCoreAsync) зовёт этот метод,
    // инлайн-создание/закрытие plan-задач в волне удалено.
    //
    // Идемпотентность — по маркеру в сторе задач: артефакт этой версии уже есть (повторный
    // клик, рестарт сервера, вторая волна той же версии) — не создаётся, возвращается как есть.
    // Прошлые артефакты фичи (другой planId или меньшая Version) снимаются withdrawn с пометкой
    // «заменено {id}» — ПОСЛЕ создания нового (пометка несёт id замены); ранний выход «уже есть»
    // ДОВОДИТ снятие: сбой между созданием и снятием не должен оставлять на повторе два активных
    // артефакта фичи. Артефакты СВЕЖЕ текущего (тот же planId с большей Version) не трогаются:
    // снятие задним числом затёрло бы более новую версию.
    //
    // planId/version берёт вызывающий из ПЕРЕЧИТАННОГО канонического плана — метод не «исправляет»
    // версию сам. null — эпик фичи не найден (или это не эпик): артефакт не записан, вызывающий
    // логирует и возвращает пустую волну.
    //
    // ResultVersion=1 и StageDecision=approved СРАЗУ (S-AP, уточнение по блокеру 10.12):
    // «Запустить» на карточке плана — это и есть решение человека по версии; волна зовётся
    // ПОСЛЕ клика и пишет артефакт уже согласованным в той же транзакции. approvedBy — автор
    // решения: человек (актор клика «Запустить») либо "auto" (авто-утверждённый добавочный
    // план старого маршрута). pending у штабного артефакта не ставится НИКОГДА: общий переход
    // в Done с pending (ApplyStageResultVersion) — для артефактов, завершающихся ДО решения
    // (interview/design/plan-задача режима task), штабной артефакт — исключение. Поэтому
    // гейт FeatureRouteLaunchRefusal не запирает свою же волну: артефакт approved ещё до
    // создания step-задач.
    // projectId/ownerId — проект и владелец записи артефакта: по умолчанию у эпика (прод:
    // эпик живёт в проекте фичи). Волна штаба передаёт проект/владельца СЕССИИ: в тестовом
    // хосте эпик заводится вне проекта (TeamWaveServiceTests.MakeStabAsync), а артефакт обязан
    // лечь в проект штаба — прежний инлайн-код создавал его с session.ProjectId (P1-2).
    public TaskItem? RecordStaffPlan(string featureId, string planId, int version,
        List<PlannedStep> steps, string? sourceSessionId = null,
        string? createdByPersonaId = null, string? createdByActorUserId = null,
        string? projectId = null, string? ownerId = null, string approvedBy = "auto")
    {
        var epic = GetById(featureId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;

        lock (_staffPlanLock)
        {
            var marker = StaffPlanMarker(planId, version);
            var featureTasks = _tasks.Values.Where(t => t.FeatureId == featureId).ToList();

            var previous = featureTasks
                .Where(t => IsStaffPlanArtifact(t)
                    && ParseStaffPlanMarker(t.Description) is { } parsed
                    && (parsed.PlanId != planId || parsed.Version < version))
                .ToList();

            var existing = featureTasks.FirstOrDefault(t => t.Role == TaskRoles.Plan
                    && t.Description?.Contains(marker, StringComparison.Ordinal) == true);

            if (existing is not null)
            {
                // Повтор после сбоя: артефакт этой версии УЖЕ в сторе, но снятие прошлых могло
                // не состояться — ранний выход обязан довести его (снятие идемпотентно: уже
                // снятому повторно ставится тот же вердикт; previous ограничен план-артефактами
                // этой фичи — чужие задачи не трогаются).
                WithdrawPreviousStaffPlans(previous, existing.Id);
                return existing;
            }

            // Тест-шов атомарности: между «маркера нет» и вставкой другой вызов не встанет —
            // он ждёт этот же замок (прод-путь — null).
            StaffPlanInterleaveHook?.Invoke();

            // Версия результата этапа-артефакта (поле P2-1): артефакт рождается с версией 1;
            // решение по нему ставит S-AP — StageDecision остаётся пустым. Версия передаётся
            // в Create (доработка P2-3, M-1): проставляется ДО первой записи стора, а не после
            // возврата — первая запись на диске уже содержит версию (повтор после открытия
            // стора новым экземпляром TaskManager находит артефакт с версией).
            var artifact = CreateInternal(projectId ?? epic.ProjectId, ownerId ?? epic.OwnerId ?? "", new CreateTaskRequest(
                Title: $"Артефакт плана: версия {version}",
                Description: $"Артефакт согласованной версии плана (чат-штаб {sourceSessionId}, план {planId}, "
                           + $"версия {version}). Шагов: {steps.Count}.\n\n{marker}",
                Status: TaskItemStatus.Done,
                FeatureId: featureId,
                Role: TaskRoles.Plan,
                // PlanSteps — из ВСЕХ под-задач версии (Lane не задаётся — у под-задачи линии нет)
                PlanSteps: steps,
                SourceSessionId: sourceSessionId,
                CreatedByPersonaId: createdByPersonaId,
                CreatedByActorUserId: createdByActorUserId,
                Labels: ["Командная реализация"]),
                targetColumn: null, allowServerRoles: false, resultVersion: 1,
                staffPlanWriter: true);

            // S-AP (уточнение по блокеру): штабной артефакт рождается УЖЕ approved —
            // «Запустить» на карточке есть решение человека по версии, волна зовётся после
            // клика. Версия результата=1 передана в Create ДО первой записи стора (M-1);
            // решение пишется здесь же, до выхода из замка, — первая запись на диске уже
            // содержит StageDecision. pending не ставится никогда (см. комментарий метода).
            artifact.StageDecision = new StageDecision
            {
                Version = 1,
                State = StageDecisionStates.Approved,
                By = approvedBy,
                At = DateTime.UtcNow,
            };

            WithdrawPreviousStaffPlans(previous, artifact.Id);
            return artifact;
        }
    }

    // Снятие прошлых артефактов плана штаб-фичи: вердикт withdrawn + пометка
    // «заменено {replacementId}». Повторное снятие идемпотентно (тот же вердикт).
    // S-AP (пункт 1): карточка старой версии помечается superseded — появилась новая версия,
    // решение по старой устарело. Пометка ставится только если решение было (старый маршрут
    // без решения не синтезирует его); ставится ДО снятия, потому что Update на незакрытой
    // задаче обнуляет вердикт (инвариант «вердикт только у закрытой») — а StageDecision
    // Update не трогает, пометка переживает снятие.
    private void WithdrawPreviousStaffPlans(List<TaskItem> previous, string replacementId)
    {
        bool supersededAny = false;
        foreach (var old in previous)
        {
            if (old.StageDecision is { } d && d.State != StageDecisionStates.Superseded)
            {
                old.StageDecision = new StageDecision
                {
                    Version = d.Version,
                    State = StageDecisionStates.Superseded,
                    By = d.By,
                    At = DateTime.UtcNow,
                    Comment = d.Comment,
                };
                supersededAny = true;
            }
            // Внутренний путь единственного писателя (P2-4): снятие прошлых артефактов —
            // часть RecordStaffPlan, гейт withdrawn его не запирает.
            UpdateInternal(old.Id, new UpdateTaskRequest(
                Verification: new TaskVerification
                {
                    VerifiedAt = DateTime.UtcNow,
                    Verdict = TaskVerdicts.Withdrawn,
                    Notes = $"заменено {replacementId}",
                }), staffPlanWriter: true);
        }
        if (supersededAny) ScheduleSave();
    }

    // ─── S-AP: решение по результату этапа (DecideStageResult) ────────────────────────────

    // Итог DecideStageResult: Applied — решение применено; Unchanged — идемпотентный повтор
    // того же решения той же версии (200 без изменений); Stale — версия не совпала с
    // ResultVersion или решение уже не pending (на двери — 409 stale_version).
    public sealed record StageDecisionApply(TaskItem Task, string Outcome);

    public static class StageDecisionOutcomes
    {
        public const string Applied = "applied";
        public const string Unchanged = "unchanged";
        public const string Stale = "stale";
    }

    // Лок решения по задаче: два параллельных решения одной версии (approve ∥ return)
    // сериализуются — ровно одно применено, второе видит State != pending и получает Stale.
    // Ключ — id задачи (не экземпляр вызывающего и не TaskManager): гонка мерится парой
    // «задача+версия», а не тем, из какого потока/экземпляра пришёл вызов.
    private readonly ConcurrentDictionary<string, Lock> _stageDecisionLocks = new(StringComparer.Ordinal);

    // Тестовый шов атомарности (образец — StaffPlanInterleaveHook): внутри лока задачи,
    // ДО чтения StageDecision. Другой вызов не встанет между чтением и записью решения.
    internal Action? StageDecisionInterleaveHook { get; set; }

    // Лимит комментария возврата (пункт 1 задачи): 1..4000 символов после Trim.
    public const int StageDecisionCommentMaxLength = 4000;

    // Единственный писатель решения по результату этапа (инвариант S-AP): человек решает
    // через REST-дверь (POST api/tasks/{id}/stage-decision) и хаб (Run/Edit карточки плана
    // штаба); MCP-инструмента нет, tasks_update/tasks_complete полей решения не несут.
    //
    // version обязателен: несовпадение с ResultVersion или StageDecision.State != pending →
    // Stale (409 на двери). Повтор того же решения той же версии → Unchanged (идемпотентно,
    // состояние не меняется). returned требует комментарий 1..4000 и переводит задачу в
    // InProgress (доработка идёт в её LinkedSessionId — ход шлёт вызывающий: вертикаль Tasks
    // не видит SessionManager); следующий Done даёт ResultVersion+1 (ApplyStageResultVersion),
    // карточка старой версии помечается superseded (WithdrawPreviousStaffPlans / замена
    // решения новой версией).
    //
    // Решение переживает рестарт: пишется в стор задач (ScheduleSave), при загрузке читается
    // как есть — принятое решение не теряется.
    // null — задача не найдена. Неверное decision/пустый комментарий/пустой actor —
    // InvalidOperationException (400-семантика, как у прочих гейтов TaskManager).
    public StageDecisionApply? DecideStageResult(string taskId, int version, string decision,
        string? comment, string actor)
    {
        if (decision is not (StageDecisionStates.Approved or StageDecisionStates.Returned
                or StageDecisionStates.Superseded))
            throw new InvalidOperationException(
                $"Недопустимое решение «{decision}». Допустимые: approved, returned, superseded.");
        var cleanComment = comment?.Trim();
        if (decision == StageDecisionStates.Returned
            && (cleanComment is null || cleanComment.Length < 1
                || cleanComment.Length > StageDecisionCommentMaxLength))
            throw new InvalidOperationException(
                $"Возврат на доработку требует комментарий от 1 до {StageDecisionCommentMaxLength} символов.");
        if (string.IsNullOrWhiteSpace(actor))
            throw new InvalidOperationException("Решение по результату этапа требует автора (actor).");

        var taskLock = _stageDecisionLocks.GetOrAdd(taskId, _ => new Lock());
        lock (taskLock)
        {
            var task = _tasks.GetValueOrDefault(taskId);
            if (task is null) return null;
            // Тест-шов атомарности: между «прочитали решение» и записью другой вызов не
            // встанет — он ждёт этот же лок (прод-путь — null).
            StageDecisionInterleaveHook?.Invoke();

            // Идемпотентный повтор: то же решение той же версии — 200 без изменений
            // (проверяется ДО гарда устаревания: после применения State уже не pending).
            if (task.StageDecision is { } current
                && current.Version == version && current.State == decision)
                return new StageDecisionApply(task, StageDecisionOutcomes.Unchanged);

            // Гард устаревания: версия не совпала или решение уже не pending.
            if (task.ResultVersion != version || task.StageDecision?.State != StageDecisionStates.Pending)
                return new StageDecisionApply(task, StageDecisionOutcomes.Stale);

            var now = DateTime.UtcNow;
            var before = Capture(task);
            task.StageDecision = new StageDecision
            {
                Version = version,
                State = decision,
                By = actor,
                At = now,
                Comment = decision == StageDecisionStates.Returned ? cleanComment : null,
            };
            task.UpdatedAt = now;
            // Ожидание «согласование vN» снято решением — гасится здесь же (пара полей
            // целиком; журнал waiting_cleared пишет WriteJournalTransitions ниже).
            if (task.AwaitingHumanSince is not null)
            {
                task.AwaitingHumanSince = null;
                task.AwaitingHumanReason = null;
            }
            if (decision == StageDecisionStates.Returned)
            {
                // Возврат на доработку: задача открывается заново — тот же сброс следов
                // закрытого цикла, что у переоткрытия в Update (иначе повторный запуск
                // исполнителя отказывает «доклад уже доставлен»).
                task.Status = TaskItemStatus.InProgress;
                task.CompletedAt = null;
                task.ColumnId = null;
                task.Verification = null;
                task.Outcome = null;
                task.CompletionDelivered = false;
                task.ReportReactionPendingAt = null;
                task.ReportReactionPendingReason = null;
                task.ClaudeResult = null;
                task.ClaudeStartedAt = null;
            }
            WriteJournalTransitions(task, before);
            ScheduleSave();
            return new StageDecisionApply(task, StageDecisionOutcomes.Applied);
        }
    }

    // S-AP (пункт 2): общий переход артефакта этапа в Done. bumpVersion — ResultVersion++
    // (инкремент делает сам переходящий в Done: RecordInterviewBrief и Update-переоткрытие;
    // RecordStaffPlan передаёт версию=1 в Create ДО первой записи стора — доработка P2-3 M-1,
    // поэтому bumpVersion=false). Решение — по СЫРОМУ полю маршрута (RouteStage.Approval):
    // true → StageDecision={N,pending} + ожидание «согласование vN»; false → approved/auto;
    // поле отсутствует (старый маршрут) → решения нет (легаси-поведение: резолвер
    // StageGates неотличим от явного — дефолт staff+plan=true запер бы старые фичи без
    // возможности согласовать, карточка плана у них уже разрешена).
    private void ApplyStageResultVersion(TaskItem task, bool bumpVersion)
    {
        if (bumpVersion) task.ResultVersion = (task.ResultVersion ?? 0) + 1;
        var approval = StageApprovalOf(task);
        if (approval is null || task.ResultVersion is not int v) return;
        var now = DateTime.UtcNow;
        task.StageDecision = approval == true
            ? new StageDecision { Version = v, State = StageDecisionStates.Pending, By = "", At = now }
            : new StageDecision { Version = v, State = StageDecisionStates.Approved, By = "auto", At = now };
        if (approval == true) SetAwaitingHuman(task.Id, $"согласование v{v}");
    }

    // Approval этапа-артефакта: СЫРОЕ поле RouteStage.Approval закреплённого маршрута эпика
    // (не резолвер StageGates — см. ApplyStageResultVersion). null — у задачи нет слепка
    // этапа, у эпика нет маршрута или у этапа поле не задано.
    private bool? StageApprovalOf(TaskItem task)
    {
        if (task.Stage is not { } stage || task.FeatureId is not { } featureId) return null;
        var epic = _tasks.GetValueOrDefault(featureId);
        return epic?.Workflow?.Stages.FirstOrDefault(s => s.Id == stage.StageId)?.Approval;
    }

    // S-AP (пункт 5): поиск артефакта плана штаб-фичи по маркеру версии (хаб Run/Edit —
    // DecideStageResult на нём). null — артефакта этой версии нет (волна ещё не стартовала
    // или фичи нет): вызывающий пропускает решение, перепланирование не блокирует.
    public TaskItem? FindStaffPlanArtifact(string featureId, string planId, int version)
    {
        var marker = StaffPlanMarker(planId, version);
        return _tasks.Values.FirstOrDefault(t => t.FeatureId == featureId
            && t.Role == TaskRoles.Plan
            && t.Description?.Contains(marker, StringComparison.Ordinal) == true);
    }

    // P2-6 (режим Executor=task): маркер адаптера «plan-задача → карточка плана» в описании
    // plan-задачи. Пишет его TeamWaveService ПОСЛЕ публикации карточки: повторная доставка
    // завершения (resume, повторный доклад) вторую карточку не публикует. Префикс вынесен
    // в константу, потому что поиск (FindTaskModePlan) сверяется по нему, а не по полному
    // маркеру с id задачи.
    public const string PlanTaskMarkerPrefix = "<!-- ccs-team-plan-task:";
    public static string PlanTaskMarker(string taskId) =>
        $"<!-- ccs-team-plan-task:{taskId} -->";

    // P2-6 (S-AP, режим task): plan-задача, ожидающая решения человека — role=plan с
    // маркером адаптера в описании и StageDecision pending. Решение по ней пишут Run/Edit
    // карточки плана штаба (DecideStageResult): в режиме task карточка и plan-задача —
    // один и тот же артефакт этапа. null — такой задачи нет (решать нечего: маршрут без
    // явного Approval, решение уже принято или карточка ещё не опубликована).
    public TaskItem? FindTaskModePlan(string featureId) =>
        _tasks.Values.FirstOrDefault(t => t.FeatureId == featureId
            && t.Role == TaskRoles.Plan
            && t.Description?.Contains(PlanTaskMarkerPrefix, StringComparison.Ordinal) == true
            && t.StageDecision?.State == StageDecisionStates.Pending);

    // Доработка 0662ef4e (взамен снятого FindTaskModePlanAny): plan-задачи фичи с
    // заданной версией результата — набор кандидатов на ОДНОЗНАЧНОЕ сопоставление
    // легаси-карточки с plan-задачей (TeamDecisionService.LinkPlanTaskToCard). Роль
    // отфильтрована здесь по смыслу имени; маркер адаптера и снятие (withdrawn)
    // проверяет вызывающий — единая проверка связи живёт у него.
    public IReadOnlyCollection<TaskItem> GetPlanTasksByResultVersion(string featureId, int resultVersion) =>
        _tasks.Values.Where(t => t.FeatureId == featureId
            && t.Role == TaskRoles.Plan
            && t.ResultVersion == resultVersion).ToList();

    // R-SA1 (M2): step-задача волны по идентичности «план+шаг» — пара (FeatureId, StepRef).
    // StepRef = id под-задачи плана: стабилен и уникален между перепланированиями (на нём
    // склеивается доработка со своим шагом, см. TeamWaveService, создание step-задач),
    // поэтому внутри фичи пара однозначно опознаёт ОДНУ step-задачу. Нужна для
    // дедупликации повторной раздачи волны: обрыв между Create задачи и сохранением
    // ссылки на под-задачу в карточке не должен порождать дубль при повторе.
    // Снятые (withdrawn) задачи не кандидаты на склейку — повтор создаст новую.
    public TaskItem? FindStepTaskByRef(string featureId, string stepRef) =>
        _tasks.Values.FirstOrDefault(t => t.FeatureId == featureId
            && t.Role == TaskRoles.Step
            && t.StepRef == stepRef
            && t.Verification?.Verdict != TaskVerdicts.Withdrawn);

    // ─── Маршрут процесса фичи (разрез workflow §1, §3, §4) ──────────────────────────
    // Замок маршрута: чтение epic.Workflow в Create и запись в ConfirmWorkflow/SetWorkflowProposal —
    // секции под одним листовым замком, шаг видит либо старый, либо новый маршрут целиком.
    private readonly Lock _workflowLock = new();

    public const string StageSkippedText = WorkflowGraph.StageSkippedText;

    // Роль этапа: rework берёт этап step; не-этапные роли (feature/consult) — null.
    private static string? StageRoleOf(string? role) =>
        role == TaskRoles.Rework ? TaskRoles.Step
        : role is not null && WorkflowRules.StageRoles.Contains(role) ? role
        : null;

    // Единственная точка записи Task.Stage (И3/И4). Эпик без Workflow — легаси, Stage = null.
    // Роль задана явно: автоназначенная роль дефекта (qa) маршрутом не режется — дефект не теряем.
    // Этап выбирает WorkflowGraph.StageFor по маршруту эпика (G2); ошибка выбора — штатный отказ.
    private void ApplyWorkflowStage(TaskItem task, string? explicitRole, string? explicitStageId)
    {
        if (task.FeatureId is null || explicitRole is null) return;
        var stageRole = StageRoleOf(task.Role);
        if (stageRole is null) return;
        var epic = GetById(task.FeatureId);
        if (epic is null) return;

        StageSnapshot snapshot;
        lock (_workflowLock)
        {
            var route = epic.Workflow;
            if (route is null) return;
            var choice = WorkflowGraph.StageFor(route.Stages, stageRole, task.Lane, explicitStageId);
            if (!choice.Ok) throw new InvalidOperationException(choice.Error);
            snapshot = BuildStageSnapshot(route, choice.StageId!, epic.ProjectId);
        }
        task.Stage = snapshot;
        if (task.PersonaId is null && snapshot.PersonaId is { Length: > 0 } stagePersona)
        {
            // Персона из этапа приходит из конфигурации шаблона, минуя входные врата дверей
            // (TaskPersonaGate в контроллере): до этой подстановки существование и арендатор
            // персоны не проверял никто. Проверяем здесь минимум — персона резолвится у
            // арендатора задачи и не чужая проектная; молча подставить недоступного
            // исполнителя нельзя (правило ValidateFeatureFields: неверное значение — отказ).
            // Полную проверку зон и кросс-проектных привязок делает только дверь; без шва
            // привязок вертикаль их не видит, поэтому здесь fail-closed по доступному.
            if (_personas is not null)
            {
                var stagePersonaEntity = _personas.GetByIdInternal(stagePersona);
                if (stagePersonaEntity is null || stagePersonaEntity.OwnerId != task.OwnerId)
                    throw new InvalidOperationException(
                        $"Персона этапа «{stagePersona}» не найдена или недоступна.");
                if (PersonaZone.IsProjectPersona(stagePersonaEntity)
                    && stagePersonaEntity.ProjectId != task.ProjectId)
                    throw new InvalidOperationException(
                        "Проектная персона этапа может выполнять только задачи своего проекта.");
            }
            else
            {
                // Шва IPersonaLookup нет — это поломка сборки DI, а не пользовательский сбой:
                // 500 по пути подтверждённого маршрута сломал бы фичу целиком. Поведение не
                // меняется (персона подставляется), но состояние не молчащее: предупреждение
                // в логе говорит, какой шв отсутствует и что проверка пропущена (R-B2-дельта).
                _log?.LogWarning(
                    "Шов IPersonaLookup не подключён: проверка персоны этапа «{StagePersona}» пропущена, "
                    + "исполнитель подставлен без проверки", stagePersona);
            }
            task.PersonaId = stagePersona;
            NormalizePersonaAssignee(task);
        }
    }

    // B11: Presence этапов шаблона ПРЕДЛОЖЕНИЯ эпика по ключу стадии проекции (FeatureTimeMath.RoleToStage);
    // off в маршрут не попадает и в словарь не входит. Несколько этапов одного ключа: on сильнее optional.
    // null — предложения нет или шаблон не найден (признак «по решению» тогда не отдаётся).
    public IReadOnlyDictionary<string, string>? ProposalPresence(TaskItem epic)
    {
        var template = ProposalTemplate(epic);
        if (template is null) return null;
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var st in template.Stages)
        {
            if (st.Presence == WorkflowStagePresence.Off) continue;
            var key = FeatureTimeMath.RoleToStage(st.Role);
            if (!result.TryGetValue(key, out var prev) || prev == WorkflowStagePresence.Optional)
                result[key] = st.Presence == WorkflowStagePresence.On ? WorkflowStagePresence.On : (prev ?? WorkflowStagePresence.Optional);
        }
        return result;
    }

    // Граф ПРЕДЛОЖЕНИЯ эпика: этапы шаблона без off (optional остаются — «по решению»), After уже
    // обойдены через убранные. Та же WorkflowGraph.Resolve, что строит подтверждаемый маршрут.
    // null — предложения нет или шаблон не найден.
    public IReadOnlyList<RouteStage>? ProposalRoute(TaskItem epic)
    {
        var template = ProposalTemplate(epic);
        return template is null ? null : WorkflowGraph.Resolve(template, []);
    }

    // Общий разбор шаблона предложения эпика (scope из предложения + поиск в хранилище).
    // null — предложения нет, хранилища нет или шаблон не найден.
    private WorkflowTemplate? ProposalTemplate(TaskItem epic)
    {
        var proposal = epic.WorkflowProposal;
        if (proposal is null || _workflows is null) return null;
        var scope = string.Equals(proposal.Scope, "project", StringComparison.Ordinal)
            ? WorkflowTemplateScope.Project : WorkflowTemplateScope.Global;
        return _workflows.Get(proposal.TemplateId, scope, epic.ProjectId);
    }

    // Тестовый шов (образец — ConfirmWorkflowInterleaveHook): подмена источника шаблона в
    // BuildStageSnapshot. Store при каждом чтении отдаёт ГЛУБОКУЮ копию (WorkflowTemplateStore.Get),
    // поэтому проверка «тот же экземпляр, не ссылка» (фича 446f75cc, B1b, контракт v1 §1) без
    // шва ненаблюдаема: тест передаёт снимку свой экземпляр шаблона и правит его словарь
    // на месте — снимок обязан остаться нетронутым. null — чтение из стора, как обычно.
    internal WorkflowTemplate? SnapshotTemplateOverride { get; set; }

    // Слепок: StageId/Lane/After — из маршрута эпика (замороженный граф), поля этапа (промпт, матрица…) —
    // из ТЕКУЩЕЙ версии шаблона по id этапа. Шаблон удалён/этап убран — слепок без полей этапа (логируем).
    private StageSnapshot BuildStageSnapshot(FeatureWorkflow route, string stageId, string? projectId)
    {
        var routeStage = route.Stages.First(s => s.Id == stageId);
        var scope = string.Equals(route.Scope, "project", StringComparison.Ordinal)
            ? WorkflowTemplateScope.Project : WorkflowTemplateScope.Global;
        var template = SnapshotTemplateOverride ?? _workflows?.Get(route.TemplateId, scope, projectId);
        var stage = template is null ? null : TemplateStageById(template, stageId);
        if (template is null || stage is null)
        {
            _log?.LogWarning("Шаблон «{Template}» или этап «{StageId}» не найден: слепок без полей этапа",
                route.TemplateId, stageId);
            return new StageSnapshot
            {
                TemplateId = route.TemplateId,
                TemplateVersion = route.ConfirmedVersion,
                Role = routeStage.Role,
                StageId = routeStage.Id,
                Lane = routeStage.Lane,
                After = routeStage.After.ToList(),
                // Признак поиска (B1) читается из ЗАМОРОЖЕННОГО маршрута, а не из шаблона:
                // слепок не зависит от наличия шаблона (ветка выше — шаблон удалён).
                NoVerdict = routeStage.NoVerdict,
                // Флаг требований фичи — заморозка маршрута, а не поле шаблона: едет и без шаблона.
                RequireRequirements = routeStage.RequireRequirements,
            };
        }
        // Контракт v1 §3 (B1b): тексты подсказки принадлежат роли и режиму поиска этапа.
        // Этап шаблона с этим id разошёлся с замороженным маршрутом (Role или NoVerdict) —
        // его тексты (и словарь, и общий OnReportPrompt) принадлежат другому этапу: в снимок
        // не пишутся. «false или не задан» — один режим (таблица контракта v1 §2); Title
        // (переименование этапа) не сравнивается — переименование расхождением не считается.
        var sameShape = string.Equals(stage.Role, routeStage.Role, StringComparison.Ordinal)
            && (stage.NoVerdict == true) == (routeStage.NoVerdict == true);
        // Глубокая копия (контракт v1 §1): снимок неизменен — правка словаря шаблона после
        // создания задачу не трогает снимок (копия, не ссылка).
        Dictionary<string, string>? outcomePrompts = null;
        if (sameShape && stage.OnReportPromptsByOutcome is { } source)
            outcomePrompts = new Dictionary<string, string>(source, StringComparer.Ordinal);
        return new StageSnapshot
        {
            TemplateId = template.Id,
            TemplateVersion = template.Version,
            Role = routeStage.Role,
            StageId = routeStage.Id,
            Lane = routeStage.Lane,
            After = routeStage.After.ToList(),
            NoVerdict = routeStage.NoVerdict,
            Specialty = stage.Specialty,
            PersonaId = Trimmed(stage.PersonaId),
            Prompt = stage.Prompt,
            // «Оркестратору после доклада» (фича 446f75cc): копируется из ТЕКУЩЕЙ версии шаблона
            // по id этапа — как Prompt. Ветка «шаблон или этап не найден» выше остаётся без поля.
            // При расхождении роли/режима с маршрутом — null (контракт v1 §3, см. sameShape).
            OnReportPrompt = sameShape ? stage.OnReportPrompt : null,
            OnReportPromptsByOutcome = outcomePrompts,
            TierStrong = stage.TierStrong,
            TierMedium = stage.TierMedium,
            TierWeak = stage.TierWeak,
            EffortStrong = stage.EffortStrong,
            EffortMedium = stage.EffortMedium,
            EffortWeak = stage.EffortWeak,
            DefaultTier = stage.DefaultTier,
            DisallowedTools = stage.DisallowedTools?.ToList(),
            McpAllow = stage.McpAllow?.ToList(),
            StallMinutes = WorkflowRules.NormalizeStall(stage.StallMinutes),
            StallPolicy = stage.StallPolicy,
            // Флаг требований фичи (шаг 2A) — ИЗ МАРШРУТА, не из шаблона: подтверждённый
            // маршрут не читает свежую настройку задним числом (правка шаблона после
            // подтверждения не меняет слепки новых задач прежнего маршрута).
            RequireRequirements = routeStage.RequireRequirements,
        };
    }

    // Этап шаблона по id этапа (Id ??= Role — нормализация та же, что у Resolve).
    private static WorkflowStage? TemplateStageById(WorkflowTemplate template, string stageId)
    {
        var nodes = WorkflowGraph.Normalize(template.Stages);
        var index = nodes.FindIndex(n => n.Id == stageId);
        return index < 0 ? null : template.Stages[index];
    }

    // Проверка маршрута без записи слепка (Update, шаги плана): stageId туда не приходит, поэтому
    // неоднозначность этапа отказом не считается — отказывает только «этап пропущен маршрутом».
    private static string? SkippedByRouteError(FeatureWorkflow route, string stageRole, string? lane)
    {
        var choice = WorkflowGraph.StageFor(route.Stages, stageRole, lane, null);
        return !choice.Ok && choice.Error!.StartsWith(WorkflowGraph.StageSkippedText, StringComparison.Ordinal)
            ? choice.Error : null;
    }

    // Смена роли/фичи в Update проходит ту же проверку маршрута, что Create: роль этапа,
    // снятая маршрутом эпика, → отказ. Без этого Create(role=qa) на снятом qa даёт 400, а
    // Create с ролью null + tasks_update {role:"qa"} — проходит (major ревью R-B2).
    // Путь задачи с неизменной ролью и фичей не проверяется: автоназначенная роль дефекта
    // (qa) маршрутом не режется — дефект не теряем. Stage здесь НЕ переписывается (И3/И4):
    // смена роли на другую роль маршрута слепок от прежнего этапа не трогает.
    private void EnsureRoleChangeInRoute(
        string? effFeatureId, string? effRole, string? effLane, string? roleBefore, string? featureIdBefore)
    {
        if (effFeatureId is null) return;
        if (effRole == roleBefore && effFeatureId == featureIdBefore) return;
        var stageRole = StageRoleOf(effRole);
        if (stageRole is null) return;
        var epic = GetById(effFeatureId);
        if (epic is null) return;
        FeatureWorkflow? route;
        lock (_workflowLock) { route = epic.Workflow; }
        if (route is null) return;
        if (SkippedByRouteError(route, stageRole, effLane) is { } error)
            throw new InvalidOperationException(error);
    }

    // Шаги плана: роль вида review/qa/final/step снята маршрутом эпика → отказ; у step с линией,
    // когда все step-этапы маршрута привязаны к линиям, линия обязана совпасть с одной из них (п.5 G2).
    // Эпик без Workflow — no-op.
    private void EnsurePlanStepsInRoute(string? featureId, List<PlannedStep> steps)
    {
        if (featureId is null || steps.Count == 0) return;
        var epic = GetById(featureId);
        if (epic is null) return;
        FeatureWorkflow? route;
        lock (_workflowLock) { route = epic.Workflow; }
        if (route is null) return;
        foreach (var step in steps)
        {
            var role = step?.Kind switch
            {
                PlannedStep.KindReview => TaskRoles.Review,
                PlannedStep.KindQa => TaskRoles.Qa,
                PlannedStep.KindFinal => TaskRoles.Final,
                _ => TaskRoles.Step,
            };
            if (SkippedByRouteError(route, role, null) is not null)
                throw new InvalidOperationException(
                    $"{StageSkippedText}: шаг «{step!.StepRef}» вида {step.Kind ?? PlannedStep.KindStep} — роль «{role}» снята в маршруте фичи.");
            if (role == TaskRoles.Step && !string.IsNullOrWhiteSpace(step!.Lane))
            {
                var stepStages = route.Stages.Where(s => s.Role == TaskRoles.Step).ToList();
                if (stepStages.All(s => s.Lane is not null))
                {
                    var lane = FeatureProjector.NormalizeLane(step.Lane);
                    if (!stepStages.Any(s => FeatureProjector.NormalizeLane(s.Lane) == lane))
                        throw new InvalidOperationException(
                            $"Шаг «{step.StepRef}»: линия «{lane}» не совпадает ни с одной линией этапов step маршрута ("
                            + string.Join(", ", stepStages.Select(s => $"{s.Id}={FeatureProjector.NormalizeLane(s.Lane)}")) + ").");
                }
            }
        }
    }

    // P2-4: маршрут эпика ведёт план штабом — область гейта plan-задачи штаб-фичи. Читается
    // СЫРОЕ поле RouteStage.Executor, а не резолвер StageGates.For: дефолт резолвера
    // (staff && isPlan) неотличим от явного (комментарий StageGates.cs:5–19). ЯВНЫЙ Executor
    // этапа plan решает раньше признака шаблона: "task" — план ведёт задача (гейта нет,
    // в том числе у builtin-team), "staff" — штаб. Fallback по TemplateId — только когда
    // поля Executor нет (старые маршруты builtin-team до v2): builtin-team ИЛИ этап plan
    // с ЯВНО Executor="staff". Для builtin-full-cycle/fast-track/parallel без поля гейта
    // нет — там план по-прежнему заводят задачей.
    private static bool RoutePlanIsStaff(FeatureWorkflow? route)
    {
        if (route is null) return false;
        var planExecutor = route.Stages.FirstOrDefault(s => s.Role == TaskRoles.Plan)?.Executor;
        if (!string.IsNullOrWhiteSpace(planExecutor))
            return string.Equals(planExecutor, WorkflowStageExecutors.Staff, StringComparison.Ordinal);
        return string.Equals(route.TemplateId, "builtin-team", StringComparison.Ordinal);
    }

    // Единственный писатель epic.WorkflowProposal (И7): рекомендатель (B4a).
    public TaskItem? SetWorkflowProposal(string epicId, WorkflowProposal? proposal)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;
        lock (_workflowLock)
        {
            epic.WorkflowProposal = proposal;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return epic;
    }

    // Авто-подтверждение маршрута включено у этого владельца (dark launch feature-workflow-auto-confirm,
    // разрез 6c51a42a). Единственная точка чтения этой оси в Tasks; без подключённого гейта — выключено.
    public bool WorkflowAutoConfirmEnabled(string ownerId) =>
        _flags?.IsEnabled(ownerId, FeatureFlagKeys.FeatureWorkflowAutoConfirm) == true;

    // Тестовый шов (образец — PlanReplaceInterleaveHook): внутри _workflowLock, ПОСЛЕ проверки
    // «маршрута ещё нет» и ДО записи. Нужен, чтобы проверить саму атомарность: другой подтверждающий
    // не может встать между проверкой и записью — он ждёт этот же замок.
    internal Action? ConfirmWorkflowInterleaveHook { get; set; }

    // Единственный писатель epic.Workflow (И7): подтверждение человека (B4b) и авто-выбор (B1).
    // Запись под замком маршрута — параллельный Create шага видит старый или новый маршрут целиком.
    // M3: onlyIfUnconfirmed — путь авто-подтверждения: проверка «маршрута ещё нет» делается ВНУТРИ замка,
    // иначе человек, подтвердивший между проверкой и записью, был бы затёрт. Маршрут уже есть — ничего
    // не пишем и возвращаем null. И7 сохраняется: писатель Workflow по-прежнему один — этот метод.
    //
    // B1 (разрез 6c51a42a §1): source — источник выбора (WorkflowConfirmationSources), он ставит
    // производные ConfirmedByUser/AutoConfirmed в этой единственной точке (human → true/false,
    // model|default → false/true): ни один вызывающий не пишет три поля сам. Неизвестное значение —
    // отказ до записи (null), как в ValidateFeatureFields: «тихо отбрасывать неверное нельзя».
    // null — вызов без источника (старый путь и тесты до этой фичи): ConfirmationSource не пишется,
    // переданные производные остаются как есть.
    //
    // B1 (§3): авто-путь (onlyIfUnconfirmed) при непустом SourceSessionId эпика и включённой оси
    // владельца пишет под этим же замком и pending-отчёт — снимок авто-выбора. Маршрут и отчёт —
    // одно состояние: два параллельных авто-подбора дают ровно один отчёт (проверку выигрывает один).
    // Ручное подтверждение отчёта не создаёт никогда: о своём выборе человеку сообщает его собственный
    // вызов, а не карточка.
    public TaskItem? ConfirmWorkflow(string epicId, FeatureWorkflow workflow, bool onlyIfUnconfirmed = false,
        string? source = null)
    {
        var result = ConfirmCore(epicId, workflow, onlyIfUnconfirmed, source, false, null);
        return result.Applied ? result.Epic : null;
    }

    // F-A2-back (ADR-045 §2): requireUnconfirmed — гейты человека (Show/Approval) меняются только
    // ДО подтверждения маршрута. Проверка «маршрут уже есть» делается ВНУТРИ замка, а не чтением
    // эпика в контроллере до записи: иначе автоподтверждение между проверкой и записью затёрлось бы
    // гейтами человека. Отказ отличим от «эпик не найден» по alreadyConfirmed. НЕ переиспользует
    // onlyIfUnconfirmed: от него зависят autoConfirmOn и сборка отчёта автоподтверждения — ручное
    // подтверждение отчёта не должно строить.
    public TaskItem? ConfirmWorkflow(string epicId, FeatureWorkflow workflow, bool onlyIfUnconfirmed,
        string? source, bool requireUnconfirmed, out bool alreadyConfirmed)
    {
        var result = ConfirmCore(epicId, workflow, onlyIfUnconfirmed, source, requireUnconfirmed, null);
        alreadyConfirmed = result.AlreadyConfirmed;
        return result.Applied ? result.Epic : null;
    }

    // ─── M2 (разрез 6fa30f10 §3 «Атомарность»): ядро подтверждения с контекстом смены ────────
    // И7 сохраняется: писатель epic.Workflow по-прежнему ровно ОДНА точка — ConfirmCore; все
    // агентские/человеческие смены (ApplyWorkflowChange, ApproveRequest, Rollback) идут через неё.
    // Контекст (WorkflowChangeContext) добавляет к записи:
    //  1. CAS: ExpectedFingerprint сверяется ВНУТРИ замка с отпечатком текущего маршрута —
    //     устаревшая preparation отклоняется кодом route_changed, без исключения наружу;
    //  2. повторная проверка мандата (Covers): active, срок, база, цель, пропуски, не-делегированный ход;
    //  3. правила §4 (WorkflowChangeRules.Check) — только для агентского пути (source=agent):
    //     человеческий confirm и откат их НЕ получают (разрез §6);
    //  4. мандат → used, запись журнала с Previous, погашение pending-заявки.
    // Сигналы — как раньше: вне замка и только после удачного Flush.
    private WorkflowChangeResult ConfirmCore(string epicId, FeatureWorkflow workflow, bool onlyIfUnconfirmed,
        string? source, bool requireUnconfirmed, WorkflowChangeContext? change)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        if (source is not null && !WorkflowConfirmationSources.All.Contains(source))
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.BadSource, Error = "Неизвестный источник подтверждения" };
        // R-M2 §1: источник agent — только через ApplyWorkflowChange с контекстом смены. Публичные
        // overload'ы зовут ConfirmCore с change: null — там пропускаются CAS, проверка мандата и
        // §4, а журнал и погашение не пишутся; дверь «agent без контекста» заменала бы маршрут
        // произвольно и без следа. Инвариант: любая запись с source=agent требует контекста
        // смены — отказ до замка и до любой записи.
        if (source == WorkflowConfirmationSources.Agent && change is null)
            return new WorkflowChangeResult
            {
                Code = WorkflowChangeCodes.BadSource,
                Error = "Агентское подтверждение возможно только со сменой маршрута (ApplyWorkflowChange).",
            };
        // Ось владельца читается ДО лока: это настройка человека, а не состояние задачи, и держать
        // чужой лок (UserStore) под нашим — второй порядок обхода без нужды.
        var autoConfirmOn = onlyIfUnconfirmed && WorkflowAutoConfirmEnabled(epic.OwnerId ?? "");
        FeatureWorkflowReport? report = null;
        var changeId = (string?)null;
        lock (_workflowLock)
        {
            if ((onlyIfUnconfirmed || requireUnconfirmed) && epic.Workflow is not null)
                return new WorkflowChangeResult { AlreadyConfirmed = true, Epic = epic };
            ConfirmWorkflowInterleaveHook?.Invoke();
            var previous = epic.Workflow;
            // Мандатная смена: CAS и повторная проверка мандата — ВНУТРИ замка (устаревшая
            // preparation и переподтверждённый человеком маршрут отклоняются здесь же).
            if (change is not null)
            {
                if (previous is null)
                    return new WorkflowChangeResult
                    {
                        Code = WorkflowChangeCodes.RouteChanged, Epic = epic,
                        Error = "Маршрут не подтверждён: агентская смена невозможна.",
                    };
                if (!string.Equals(WorkflowChangeRules.Fingerprint(previous), change.ExpectedFingerprint,
                        StringComparison.Ordinal))
                    return new WorkflowChangeResult
                    {
                        Code = WorkflowChangeCodes.RouteChanged, Epic = epic,
                        Error = "Маршрут изменился с момента подготовки смены.",
                    };
                if (change.MandateId is not null)
                {
                    var mandate = epic.WorkflowMandate;
                    if (mandate is null || mandate.Id != change.MandateId
                        || mandate.State != FeatureWorkflowMandateStates.Active)
                        return new WorkflowChangeResult
                        {
                            Code = WorkflowChangeCodes.MandateInvalid, Epic = epic,
                            Error = "Мандат не найден, не активен или уже израсходован.",
                        };
                    // Covers повторяет active/срок/базу и добавляет цель, пропуски и
                    // не-делегированный ход: повторная проверка под замком — после CAS.
                    if (!WorkflowChangeRules.Covers(mandate, previous, workflow, change.Delegated, DateTime.UtcNow))
                        return new WorkflowChangeResult
                        {
                            Code = WorkflowChangeCodes.MandateInvalid, Epic = epic,
                            Error = "Мандат не покрывает запрошенную смену маршрута.",
                        };
                }
                // Запреты §4 — только агентский путь: человеческий confirm и откат их не получают.
                if (source == WorkflowConfirmationSources.Agent)
                {
                    var ruleErrors = WorkflowChangeRules.Check(previous, workflow, FeatureTasksOf(epicId));
                    if (ruleErrors.Count > 0)
                        return new WorkflowChangeResult
                        {
                            Code = WorkflowChangeCodes.RulesDenied, Epic = epic,
                            Error = string.Join(" ", ruleErrors),
                        };
                }
            }
            if (source is not null)
            {
                workflow.ConfirmationSource = source;
                workflow.ConfirmedByUser = source == WorkflowConfirmationSources.Human;
                // M2: agent — НЕ автоподбор, поэтому AutoConfirmed только у model/default
                // (ранее — «всё, что не human»).
                workflow.AutoConfirmed = source is WorkflowConfirmationSources.Model or WorkflowConfirmationSources.Default;
            }
            // M2 (разрез §2): журнал и гашение — при ЛЮБОЙ подтверждённой смене маршрута, что
            // застала прежний маршрут. Авто-путь сюда не доходит: onlyIfUnconfirmed требует
            // отсутствия маршрута. Ручной confirm без контекста тоже пишет журнал (Source=human) —
            // откат доступен и для ручных смен.
            if (previous is not null && (change is not null || source == WorkflowConfirmationSources.Human))
            {
                changeId = Guid.NewGuid().ToString();
                var entry = new FeatureWorkflowChange
                {
                    Id = changeId,
                    At = DateTime.UtcNow,
                    Source = source ?? WorkflowConfirmationSources.Human,
                    ActorUserId = change?.ActorUserId,
                    SessionId = change?.SessionId,
                    PersonaId = change?.PersonaId,
                    MandateId = change?.MandateId,
                    RequestId = change?.RequestId,
                    Reason = change?.Reason,
                    Previous = CloneRoute(previous),
                    Kind = change?.Kind ?? FeatureWorkflowChangeKinds.Change,
                };
                var history = epic.WorkflowHistory ??= [];
                history.Add(entry);
                // FIFO: хвост журнала — последние MaxHistoryEntries записей.
                while (history.Count > WorkflowChangeRules.MaxHistoryEntries) history.RemoveAt(0);
                // Мандат одноразовый: применённый → used.
                if (change?.MandateId is { } mandateId
                    && epic.WorkflowMandate is { } used && used.Id == mandateId)
                {
                    used.State = FeatureWorkflowMandateStates.Used;
                    used.UsedAt = entry.At;
                    used.UsedChangeId = entry.Id;
                }
                // Заявка: одобрение применяет ровно её (approved); любая другая pending —
                // superseded (новая заявка или подтверждение человека).
                if (epic.WorkflowChangeRequest is { State: FeatureWorkflowChangeRequestStates.Pending } request)
                    request.State = change?.RequestId is { } requestId && requestId == request.Id
                        ? FeatureWorkflowChangeRequestStates.Approved
                        : FeatureWorkflowChangeRequestStates.Superseded;
            }
            if (autoConfirmOn && epic.SourceSessionId is { Length: > 0 } sourceSession)
                report = BuildWorkflowReportLocked(epic, workflow, sourceSession);
            epic.Workflow = workflow;
            if (report is not null) epic.WorkflowReport = report;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        var outcome = new WorkflowChangeResult { Applied = true, ChangeId = changeId, Epic = epic };
        ScheduleSave();
        // Оба сигнала — вне _workflowLock и только после удачного Flush: одного на оба (разрез
        // 6c51a42a §3 и B3 «Персоны заводят фичи сами», продолжение). Сигнал, построенный по
        // незаписанному состоянию, теряется при крахе процесса: карточка, отправленная по
        // недозаписанному отчёту, не повторится — но сам отчёт остаётся pending в сторе и
        // поднимется при старте доставщика (B2); недоставленное продолжение поднимает startup
        // recovery по стору операций. Неудача Flush — ни одного сигнала: состояние в памяти,
        // запись догонит следующая правка, о ней сообщает лог (инвариант B1: отчёт не уходит
        // в доставку по недозаписанному маршруту).
        // Любое успешное подтверждение (ручное и авто) даёт ровно один сигнал маршрута; повторные
        // решения не будят дважды — это держит CAS подписчика, а не фильтр здесь. Сигнал доставки
        // — только когда есть что доставить: ручное подтверждение отчёт не создаёт никогда.
        try { Flush(); }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "маршрут {Epic}: состояние не доехало до диска — ни сигнала продолжения, ни сигнала доставки; отчёт остаётся pending", epicId);
            return outcome;
        }
        try { WorkflowRouteRecorded?.Invoke(epic); }
        catch (Exception ex)
        {
            // Подписчик не роняет путь подтверждения: его исключения остаются у него (BackgroundService)
            _log?.LogWarning(ex, "маршрут {Epic}: сигнал подписчику продолжения не дошёл", epicId);
        }
        if (report is not null)
        {
            try { WorkflowReportPending?.Invoke(epic); }
            catch (Exception ex)
            {
                _log?.LogWarning(ex, "отчёт маршрута {Epic}: сигнал подписчику доставки не дошёл — пойдёт по pending", epicId);
            }
        }
        return outcome;
    }

    // Снимок авто-выбора для отчёта (разрез 6c51a42a §4): источник, шаблон и его теперешнее имя,
    // снятые этапы, время — то, что карточка в чате покажет как факт авто-выбора. Имя шаблона
    // читается под _workflowLock: тот же порядок лока, что у BuildStageSnapshot (чтение стора
    // шаблонов внутри лока маршрута уже есть в этом файле). Имя берётся с текущей версии шаблона;
    // если шаблон удалён — его id: карточка обязана говорить правду, а не выдуманное имя.
    private FeatureWorkflowReport BuildWorkflowReportLocked(TaskItem epic, FeatureWorkflow workflow, string sourceSessionId)
    {
        var scope = string.Equals(workflow.Scope, "project", StringComparison.Ordinal)
            ? WorkflowTemplateScope.Project : WorkflowTemplateScope.Global;
        var name = _workflows?.Get(workflow.TemplateId, scope, epic.ProjectId)?.Name;
        return new FeatureWorkflowReport
        {
            State = FeatureWorkflowReportStates.Pending,
            SourceSessionId = sourceSessionId,
            ConfirmationSource = workflow.ConfirmationSource ?? "",
            TemplateId = workflow.TemplateId,
            TemplateName = string.IsNullOrWhiteSpace(name) ? workflow.TemplateId : name!,
            Skipped = workflow.Skipped.ToList(),
            ConfirmedAt = workflow.ConfirmedAt,
        };
    }

    // B1/B2: занять отчёт доставки (pending → sending) под замком маршрута. Ровно один вызов
    // получает true: второй доставщик этого же процесса — нет; после краха процесса отчёт
    // остаётся pending и берётся заново (дубль карточки не даёт AppendStoredOnceAsync, B2).
    public bool TryClaimWorkflowReport(string featureId)
    {
        var epic = GetById(featureId);
        if (epic is null) return false;
        lock (_workflowLock)
        {
            if (epic.WorkflowReport is not { } r || r.State != FeatureWorkflowReportStates.Pending) return false;
            r.State = FeatureWorkflowReportStates.Sending;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return true;
    }

    // B1/B2: итост доставки отчёта. sent — карточка записана в чат; pending — временный сбой
    // записи, отчёт возвращается в очередь с причиной (журнал повторов); skipped — терминально
    // не доставляется (чата нет/чужой/не того проекта), без карточки и без нового чата.
    // Переход разрешён только из pending/sending: доставщик не может «доставить» уже доставленный
    // или закрытый отчёт. Возвращает false, если отчёта нет или переход недопустим.
    public bool SettleWorkflowReport(string featureId, string state, string? reason = null)
    {
        if (!FeatureWorkflowReportStates.All.Contains(state) || state == FeatureWorkflowReportStates.Sending)
            return false;
        var epic = GetById(featureId);
        if (epic is null) return false;
        lock (_workflowLock)
        {
            if (epic.WorkflowReport is not { } r) return false;
            var from = r.State == FeatureWorkflowReportStates.Pending || r.State == FeatureWorkflowReportStates.Sending;
            if (!from) return false;
            // sent имеет смысл только для занятого отчёта: «доставлен» без занятия — ошибка вызова.
            if (state == FeatureWorkflowReportStates.Sent && r.State != FeatureWorkflowReportStates.Sending) return false;
            r.State = state;
            r.Reason = string.IsNullOrWhiteSpace(reason) ? null : reason.Trim();
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return true;
    }

    // B03: человек отказался от обновления v1→vN. Правит только поле DismissedUpdateVersion уже
    // подтверждённого маршрута (граф, шаблон и версия подтверждения не трогаются), под замком маршрута.
    // null — эпика нет или маршрут не подтверждён.
    public TaskItem? KeepWorkflowVersion(string epicId, int templateVersion)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;
        lock (_workflowLock)
        {
            if (epic.Workflow is null) return null;
            epic.Workflow.DismissedUpdateVersion = templateVersion;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return epic;
    }

    // ─── M2 (разрез 6fa30f10 §1–§3): мандат, заявка, журнал, откат ────────────────────────────
    // Все методы пишут только поля мандата/заявки/журнала на эпике под _workflowLock; epic.Workflow
    // пишет по-прежнему ровно одна точка — ConfirmCore (И7). Отказы — результат-отказ с кодом
    // (WorkflowChangeCodes), без исключений наружу: коды маппят вызывающие слои (M3 REST → 400/409).

    // Закрытие эпика (Done) гасит механизм смены маршрута: активный мандат → revoked,
    // pending-заявка → rejected. Вызывается из Update на переходе эпика в Done (единый путь
    // закрытия — через Update); под _workflowLock, как и остальные писатели этих полей.
    private void ExtinguishRouteChangeMechanismLocked(TaskItem epic)
    {
        if (epic.WorkflowMandate is { State: FeatureWorkflowMandateStates.Active })
            epic.WorkflowMandate.State = FeatureWorkflowMandateStates.Revoked;
        if (epic.WorkflowChangeRequest is { State: FeatureWorkflowChangeRequestStates.Pending })
            epic.WorkflowChangeRequest.State = FeatureWorkflowChangeRequestStates.Rejected;
    }

    // Выдача мандата (разрез §2): только человеком, только на подтверждённый открытый эпик.
    // Цель (target — построенный WorkflowRouteBuilder целевой маршрут) проходит проверки §4
    // (WorkflowChangeRules.Check) при выдаче; повторная проверка — при применении (ConfirmCore).
    // BaseFingerprint мандата обязан совпадать с отпечатком текущего маршрута (fail-closed):
    // мандат, выданный под устаревший маршрут, не принимается. Прежний активный → revoked.
    public WorkflowChangeResult IssueMandate(string epicId, FeatureWorkflow target, FeatureWorkflowMandate mandate)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        lock (_workflowLock)
        {
            if (epic.Status == TaskItemStatus.Done)
                return new WorkflowChangeResult { Code = WorkflowChangeCodes.FeatureClosed, Epic = epic, Error = "Фича закрыта" };
            var current = epic.Workflow;
            if (current is null)
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.RouteNotConfirmed, Epic = epic,
                    Error = "Маршрут не подтверждён: мандат выдаётся на подтверждённый маршрут.",
                };
            if (!string.Equals(mandate.BaseFingerprint, WorkflowChangeRules.Fingerprint(current), StringComparison.Ordinal))
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.RouteChanged, Epic = epic,
                    Error = "Отпечаток мандата не совпадает с текущим маршрутом.",
                };
            var ruleErrors = WorkflowChangeRules.Check(current, target, FeatureTasksOf(epicId));
            if (ruleErrors.Count > 0)
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.RulesDenied, Epic = epic, Error = string.Join(" ", ruleErrors),
                };
            if (epic.WorkflowMandate is { State: FeatureWorkflowMandateStates.Active } previousMandate)
                previousMandate.State = FeatureWorkflowMandateStates.Revoked;
            mandate.State = FeatureWorkflowMandateStates.Active;
            epic.WorkflowMandate = mandate;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return new WorkflowChangeResult { Applied = true, Epic = epic };
    }

    // Отзыв мандата: активный → revoked (использованный/отозванный не трогается).
    public TaskItem? RevokeMandate(string epicId)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;
        var changed = false;
        lock (_workflowLock)
        {
            if (epic.WorkflowMandate is { State: FeatureWorkflowMandateStates.Active })
            {
                epic.WorkflowMandate.State = FeatureWorkflowMandateStates.Revoked;
                epic.UpdatedAt = DateTime.UtcNow;
                changed = true;
            }
        }
        if (changed) ScheduleSave();
        return epic;
    }

    // Подача заявки агентом без покрытия мандатом: одна pending на эпик, новая вытесняет прежнюю
    // (superseded). Маршрут не пишет — только заявка (решение человека — ApproveRequest/Reject).
    public WorkflowChangeResult SubmitWorkflowChangeRequest(string epicId, FeatureWorkflowChangeRequest request)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        lock (_workflowLock)
        {
            if (epic.Status == TaskItemStatus.Done)
                return new WorkflowChangeResult { Code = WorkflowChangeCodes.FeatureClosed, Epic = epic, Error = "Фича закрыта" };
            if (epic.WorkflowChangeRequest is { State: FeatureWorkflowChangeRequestStates.Pending } previousRequest)
                previousRequest.State = FeatureWorkflowChangeRequestStates.Superseded;
            request.State = FeatureWorkflowChangeRequestStates.Pending;
            epic.WorkflowChangeRequest = request;
            epic.UpdatedAt = DateTime.UtcNow;
        }
        ScheduleSave();
        return new WorkflowChangeResult { Applied = true, Epic = epic };
    }

    // Одобрение заявки человеком: применяет ЕЁ сразу (разрез §2): источник human, в журнале
    // RequestId; цель строится из полей заявки тем же WorkflowRouteBuilder, что и confirm (Г1).
    // CAS по отпечатку базы заявки: маршрут сменился с подачи — отказ route_changed (409 на REST).
    // Финал M3: дополнительно сверяется отпечаток ЦЕЛИ (request.Fingerprint) с целью,
    // перестроенной по текущей версии шаблона, — правка шаблона после подачи не проходит.
    public WorkflowChangeResult ApproveRequest(string epicId, string requestId)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        lock (_workflowLock)
        {
            if (epic.WorkflowChangeRequest is not { } request || request.Id != requestId
                || request.State != FeatureWorkflowChangeRequestStates.Pending)
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.NotPending, Epic = epic,
                    Error = "Заявка не найдена или уже не ожидает решения.",
                };
            var current = epic.Workflow;
            if (current is null
                || !string.Equals(WorkflowChangeRules.Fingerprint(current), request.BaseFingerprint, StringComparison.Ordinal))
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.RouteChanged, Epic = epic,
                    Error = "Маршрут изменился с момента подачи заявки.",
                };
            if (_workflows is null)
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.InvalidTarget, Epic = epic,
                    Error = "Каталог шаблонов не подключён: заявку применить нельзя.",
                };
            var built = WorkflowRouteBuilder.Build(_workflows, epic, request.TemplateId, request.Skipped, null);
            if (built is WorkflowRouteBuilder.Result.Fail fail)
                return new WorkflowChangeResult { Code = WorkflowChangeCodes.InvalidTarget, Epic = epic, Error = fail.Error };
            var done = (WorkflowRouteBuilder.Result.Done)built;
            var target = new FeatureWorkflow
            {
                TemplateId = done.Entry.Template.Id,
                Scope = done.Entry.Scope == WorkflowTemplateScope.Project ? "project" : "global",
                Stages = done.Stages,
                Skipped = done.Skipped,
                Gates = done.AppliedGates,
                ConfirmedVersion = done.Entry.Template.Version,
                ConfirmedAt = DateTime.UtcNow,
            };
            // Финал M3 (вердикт 2408ee6c §1): одобрение применяет ровно ту цель, отпечаток
            // которой зафиксирован при подаче заявки. Цель перестроена по ТЕКУЩЕЙ версии
            // шаблона; ConfirmedVersion входит в отпечаток, поэтому любая правка шаблона
            // (включая переписывание без final/merge) даёт расхождение → отказ route_changed
            // (409 на REST), ничего не применяем. Пустой отпечаток (заявка без цели) тоже
            // не подтверждён: доказать «ровно её» нечем — тот же отказ.
            if (!string.Equals(WorkflowChangeRules.Fingerprint(target), request.Fingerprint,
                    StringComparison.Ordinal))
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.RouteChanged, Epic = epic,
                    Error = "Шаблон переписан с момента подачи заявки: цель одобрения не совпадает.",
                };
            // Запись — тем же ConfirmCore (И7): CAS по базе заявки повторётся под замком;
            // в журнале Change.RequestId → запись approved, Previous — текущий маршрут.
            return ConfirmCore(epicId, target, false, WorkflowConfirmationSources.Human, false,
                new WorkflowChangeContext
                {
                    ExpectedFingerprint = request.BaseFingerprint,
                    RequestId = request.Id,
                    ActorUserId = request.ActorUserId,
                    SessionId = request.BySessionId,
                    PersonaId = request.PersonaId,
                    Reason = request.Reason,
                });
        }
    }

    // Отклонение заявки: pending → rejected (причина — на совести вызывающего слоя, в модели
    // поля для неё нет: Reason заявки — текст агента, не человека). Решение «применено ли»
    // принимается ПОД замком и возвращается результатом (как у остальных методов M2): повторный
    // отказ или не та заявка — NotPending без записи; вызывающему слою не нужно дочитывать
    // состояние после вызова, где конкурентная подача новой заявки дала бы ложный вердикт.
    public WorkflowChangeResult RejectRequest(string epicId, string requestId)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        var changed = false;
        lock (_workflowLock)
        {
            if (epic.WorkflowChangeRequest is { } request && request.Id == requestId
                && request.State == FeatureWorkflowChangeRequestStates.Pending)
            {
                request.State = FeatureWorkflowChangeRequestStates.Rejected;
                epic.UpdatedAt = DateTime.UtcNow;
                changed = true;
            }
        }
        if (changed) ScheduleSave();
        return changed
            ? new WorkflowChangeResult { Applied = true, Epic = epic }
            : new WorkflowChangeResult
            {
                Code = WorkflowChangeCodes.NotPending, Epic = epic,
                Error = "Заявка не найдена или уже не ожидает решения.",
            };
    }

    // Откат к прежнему маршруту (разрез §2, §5 «любая смена откатывается одним кликом»):
    // только ПОСЛЕДНЯЯ запись журнала; восстанавливает её Previous ЦЕЛИКОМ, Gates включительно
    // (возврат к собственному прежнему состоянию человека — это не изменение гейтов). Если
    // маршрут после этой записи уже менялся, на журнале стоит новая запись — «последняя»
    // проверка её и отклоняет (409 на REST); KeepWorkflowVersion отпечаток не двигает.
    public WorkflowChangeResult Rollback(string epicId, string changeId)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            return new WorkflowChangeResult { Code = WorkflowChangeCodes.NotFound, Error = "Фича не найдена" };
        lock (_workflowLock)
        {
            var history = epic.WorkflowHistory;
            var current = epic.Workflow;
            if (current is null || history is null || history.Count == 0 || history[^1].Id != changeId)
                return new WorkflowChangeResult
                {
                    Code = WorkflowChangeCodes.NotLastChange, Epic = epic,
                    Error = "Откат доступен только для последней записи журнала.",
                };
            var restored = CloneRoute(history[^1].Previous);
            return ConfirmCore(epicId, restored, false, WorkflowConfirmationSources.Human, false,
                new WorkflowChangeContext
                {
                    ExpectedFingerprint = WorkflowChangeRules.Fingerprint(current),
                    Kind = FeatureWorkflowChangeKinds.Rollback,
                });
        }
    }

    // Агентская смена маршрута по мандату (разрез §3): покрывающий вызывающий слой (MCP) уже
    // проверил Covers и правила; ConfirmCore повторяет их под замком (CAS, мандат, Check).
    // Делегированный ход не применяет ничего — только заявка (решение вызывающего слоя).
    public WorkflowChangeResult ApplyWorkflowChange(string epicId, FeatureWorkflow target, WorkflowChangeContext change)
    {
        if (change.MandateId is null)
            return new WorkflowChangeResult
            {
                Code = WorkflowChangeCodes.MandateInvalid,
                Error = "Агентская смена маршрута применяется только по мандату.",
            };
        return ConfirmCore(epicId, target, false, WorkflowConfirmationSources.Agent, false, change);
    }

    // Задачи фичи для проверки миграции (Check §4): живые и закрытые; сироты слепков
    // (StageId пуст) исключаются внутри Check.
    private List<TaskItem> FeatureTasksOf(string epicId) =>
        _tasks.Values.Where(t => t.FeatureId == epicId).ToList();

    // Полная копия маршрута для журнала (Previous): без клонирования журнал хранил бы ссылку на
    // объект, который следующий ConfirmCore заменит в epic.Workflow, — откат восстановил бы не то.
    private static FeatureWorkflow CloneRoute(FeatureWorkflow r) => new()
    {
        TemplateId = r.TemplateId,
        Scope = r.Scope,
        Stages = r.Stages.Select(s => new RouteStage
        {
            Id = s.Id, Role = s.Role, Lane = s.Lane, Title = s.Title,
            After = [.. s.After],
            Presence = s.Presence, Show = s.Show, Approval = s.Approval, Executor = s.Executor,
            // B1b (фича 446f75cc): NoVerdict раньше не копировался — признак поиска терялся
            // в журнале (Previous) и при откате маршрута. На отпечаток не влияет:
            // WorkflowChangeRules.Fingerprint его не содержит, мандаты не инвалидируются.
            NoVerdict = s.NoVerdict,
            RequireRequirements = s.RequireRequirements,
        }).ToList(),
        Skipped = [.. r.Skipped],
        ConfirmedVersion = r.ConfirmedVersion,
        ConfirmedAt = r.ConfirmedAt,
        ConfirmedByUser = r.ConfirmedByUser,
        AutoConfirmed = r.AutoConfirmed,
        ConfirmationSource = r.ConfirmationSource,
        DismissedUpdateVersion = r.DismissedUpdateVersion,
        Gates = r.Gates is null ? null : new Dictionary<string, StageGateOverride>(r.Gates, StringComparer.Ordinal),
    };

    // ─── P2-2: этап «Интервью» — артефакт и бриф (разрез d605d245 §1.1) ────────────────
    // Инвариант: interview-задачу пишут ТОЛЬКО RecordInterviewStart/RecordInterviewBrief.
    // Внешние двери (MCP/REST Create/Update) роль interview отклоняют (ValidateFeatureFields:
    // роли нет в TaskRoles.All, allowServerRoles=false), а tasks_complete interview-задачи
    // переадресуется в RecordInterviewBrief из ключевого чата (ранняя ветка Update — до
    // мутаций, отказ не оставляет полузаписанного артефакта). Ключ идемпотентности — маркер
    // в Description: живёт в сторе задач, переживает рестарт (образец — <!-- ccs-feature-start:… -->,
    // FeatureStartSaga.cs:288).
    //
    // Замок — _interviewLock (замок задач P2-2): поиск маркера и вставка идут под ним,
    // иначе два одновременных старта оба увидят «эпика нет» и создадут дубль (мутация
    // «поиск маркера вне замка» краснеет тестом Интервью_ДваСтарта_ОднаЗадача).
    private readonly Lock _interviewLock = new();

    // Префикс маркера interview-задачи: <!-- ccs-interview:{epicId}:{stageId} -->.
    public const string InterviewMarkerPrefix = "<!-- ccs-interview:";

    // Тестовый шов (образец — ConfirmWorkflowInterleaveHook): внутри _interviewLock, ПОСЛЕ
    // поиска маркера и ДО вставки. Нужен, чтобы проверить саму атомарность: другой старт не
    // может встать между поиском и вставкой — он ждёт этот же замок. Мутация «поиск маркера
    // вне замка» красит Интервью_ДваСтарта_ОднаЗадача (второй старт видит пустой поиск).
    internal Action? InterviewStartInterleaveHook { get; set; }

    internal static string InterviewMarker(string epicId, string stageId) =>
        $"{InterviewMarkerPrefix}{epicId}:{stageId} -->";

    // Interview-задача фичи (на фичу не больше одной — WorkflowRules.SingleRoles).
    // Вызывается ПОД _interviewLock: вне замка поиск не атомарен с вставкой.
    private TaskItem? FindInterviewTask(string epicId) =>
        _tasks.Values.FirstOrDefault(t => t.Role == TaskRoles.Interview && t.FeatureId == epicId);

    // Presence этапа interview в маршруте эпика (StageGates — единственный резолвер
    // дефолтов). null — маршрута нет или interview-этапа в нём нет: легаси-фича ведёт
    // себя как optional, артефакт не создаётся (P2-2 пункт 7).
    internal string? InterviewPresence(TaskItem epic)
    {
        var route = epic.Workflow;
        if (route is null) return null;
        var stage = route.Stages.FirstOrDefault(s => s.Role == TaskRoles.Interview);
        if (stage is null) return null;
        return StageGates.For(route, stage.Id, staff: true)?.Presence;
    }

    // Вход этапа в работу (P2-2 пункт 1): создаёт задачу role=interview (FeatureId,
    // Stage.StageId из маршрута эпика, LinkedSessionId = ключевой чат, Status=InProgress).
    // Повторный вызов возвращает ту же задачу по маркеру эпика+этапа — два одновременных
    // старта дают одну задачу (ключ — маркер, а не экземпляр; поиск и вставка под замком).
    //
    // R-P2-2 (критерий c2): LinkedSessionId — КЛЮЧЕВОЙ чат фичи по штатному правилу
    // FeatureKeyChain.FirstLive (первое живое звено цепочки), а не чат создания эпика:
    // эпик часто заводят в чате человека, а фичу ведёт оркестратор из своего чата, и
    // бриф закрывается именно из него. Боевой путь (TeamEnableService) передаёт ключ,
    // вычисленный по живому справочнику сессий; keySessionId=null — справочника нет
    // (прямая сборка, тесты): берётся первое звено цепочки (FirstLive с тривиальным
    // предикатом — живость без справочника не проверить). Пустая цепочка → null:
    // тогда закрывать интервью не из какого чата — переадресация Update отказывает,
    // карточка цела (fail-closed).
    public TaskItem RecordInterviewStart(string epicId, string stageId, string? keySessionId = null)
    {
        var epic = GetById(epicId);
        if (epic is null || epic.Role != TaskRoles.Feature)
            throw new InvalidOperationException($"Интервью требует эпик фичи: «{epicId}» не найден или это не эпик.");
        if (string.IsNullOrWhiteSpace(stageId))
            throw new InvalidOperationException("Интервью требует id этапа маршрута (stageId).");

        lock (_interviewLock)
        {
            var marker = InterviewMarker(epicId, stageId.Trim());
            var existing = FindInterviewTask(epicId);
            if (existing is not null)
            {
                if (existing.Description?.Contains(marker, StringComparison.Ordinal) == true)
                    return existing;
                // Интервью-задача другого этапа той же фичи: правило «интервью не больше
                // одного» нарушено — это инвариант данных, а не штатный повтор.
                throw new InvalidOperationException(
                    $"У фичи «{epicId}» уже есть интервью-задача «{existing.Id}» "
                    + $"этапа «{existing.Stage?.StageId}» — второй этап interview заводится только после её закрытия.");
            }
            // Тест-шов атомарности: между «маркера нет» и вставкой другой старт не встанет —
            // он ждёт этот же замок (прод-путь — null).
            InterviewStartInterleaveHook?.Invoke();
            // Ключевой чат фичи (R-P2-2): переданный боевым путём (с живостью) или первое
            // звено цепочки — вычисление не копируется, зовётся штатный FeatureKeyChain.
            var featureTasks = _tasks.Values.Where(t => t.FeatureId == epicId).ToList();
            var linkedSessionId = keySessionId
                ?? FeatureKeyChain.FirstLive(FeatureKeyChain.Of(epic, featureTasks), _ => true);
            return Create(epic.ProjectId, epic.OwnerId ?? "", new CreateTaskRequest(
                Title: $"Интервью: {epic.Title}",
                Description: marker,
                Status: TaskItemStatus.InProgress,
                LinkedSessionId: linkedSessionId,
                FeatureId: epicId,
                Role: TaskRoles.Interview,
                StageId: stageId.Trim()),
                allowServerRoles: true);
        }
    }

    // Запись брифа интервью (P2-2 пункт 2): ResultMarkdown = бриф, Status=Done,
    // ResultVersion++. skipped допустим только с причиной 1..200 символов (иначе отказ
    // ДО мутаций — полузаписанного артефакта не остаётся) и только когда этап interview
    // не обязателен (Presence != on); причина попадает в бриф и карточку. Повторный вызов
    // по уже Done-задаче ничего не перезаписывает (идемпотентность: два брифа — одна
    // версия); устаревший бриф от старой версии новой не затирает.
    // null — у фичи нет interview-задачи (легаси без interview-этапа: артефакт не создаётся).
    public TaskItem? RecordInterviewBrief(string epicId, string text, string outcome, string? reason = null)
    {
        if (outcome != InterviewBriefOutcomes.Held && outcome != InterviewBriefOutcomes.Skipped)
            throw new InvalidOperationException(
                $"Недопустимый исход интервью «{outcome}». Допустимые: {InterviewBriefOutcomes.Held}, "
                + $"{InterviewBriefOutcomes.Skipped}.");
        var cleanReason = reason?.Trim();
        if (outcome == InterviewBriefOutcomes.Skipped
            && (cleanReason is null
                || cleanReason.Length < FeatureInterviewBrief.ReasonMinLength
                || cleanReason.Length > FeatureInterviewBrief.ReasonMaxLength))
            throw new InvalidOperationException(
                $"Пропуск интервью требует причину от {FeatureInterviewBrief.ReasonMinLength} "
                + $"до {FeatureInterviewBrief.ReasonMaxLength} символов.");

        lock (_interviewLock)
        {
            var epic = GetById(epicId);
            if (epic is null || epic.Role != TaskRoles.Feature) return null;
            var task = FindInterviewTask(epicId);
            if (task is null) return null;
            // Идемпотентность: бриф уже записан — повтор не перезаписывает (устаревший
            // бриф от старой версии не затирает новую; два брифа — одна версия).
            if (task.Status == TaskItemStatus.Done) return task;

            // Пропуск обязательного этапа — отказ до мутаций (карточка целая).
            if (outcome == InterviewBriefOutcomes.Skipped
                && InterviewPresence(epic) == WorkflowStagePresence.On)
                throw new InvalidOperationException(
                    "Интервью этой фичи обязательно (Presence=on): пропуск не допускается.");

            var before = Capture(task);
            task.ResultMarkdown = outcome == InterviewBriefOutcomes.Skipped
                ? BuildSkippedBrief(cleanReason!, text)
                : text;
            task.Status = TaskItemStatus.Done;
            task.CompletedAt = DateTime.UtcNow;
            // Версия результата этапа-артефакта (P2-1 поле): ++ при переходе в Done.
            task.ResultVersion = (task.ResultVersion ?? 0) + 1;
            // S-AP (пункт 2): общий переход в Done — решение по этапу маршрута
            // (pending/approved-auto). Версия уже инкрементирована выше — bumpVersion=false.
            ApplyStageResultVersion(task, bumpVersion: false);
            task.UpdatedAt = DateTime.UtcNow;
            // SetAwaitingHuman уже записал «waiting» — снимок выравниваем, чтобы
            // WriteJournalTransitions не дублировал его.
            before.AwaitingHumanSince = task.AwaitingHumanSince;
            before.AwaitingHumanReason = task.AwaitingHumanReason;
            WriteJournalTransitions(task, before);
            ScheduleSave();
            LogTask(task, ProjectEventTypes.TaskCompleted, $"Записан бриф интервью «{task.Title}»");
            return task;
        }
    }

    // ResultMarkdown пропущенного интервью: метка + причина одной строкой (читатель
    // FeatureInterviewBrief.ParseReason), затем необязательный текст контекста.
    internal static string BuildSkippedBrief(string reason, string? text)
    {
        var sb = new StringBuilder();
        sb.AppendLine(FeatureInterviewBrief.SkippedMarker);
        sb.AppendLine(FeatureInterviewBrief.ReasonPrefix + reason);
        if (!string.IsNullOrWhiteSpace(text))
        {
            sb.AppendLine();
            sb.AppendLine(text.Trim());
        }
        return sb.ToString();
    }

    // Локи по FeatureId (не по экземпляру менеджера и не глобальный): сериализуют только создание
    // планов ОДНОЙ фичи. Записи в словаре на фичу не чистятся — их число ограничено числом фич.
    private readonly ConcurrentDictionary<string, object> _planLocks = new(StringComparer.Ordinal);

    // Тестовый шов: вызывается внутри лока между поиском пересекающихся планов и вставкой
    // нового — детерминированная точка интерливинга для теста гонки.
    internal Action? PlanReplaceInterleaveHook { get; set; }

    // Вставка задачи в стор. Для плана с шагами (B3, «последний план вместо объединения»):
    // планы того же владельца и FeatureId с пересекающимися ключами шагов снимаются
    // (withdrawn, «заменён планом {id}») — секция «найти → снять → вставить» под локом фичи, иначе
    // два одновременных Create оставили бы оба плана живыми. Победитель — поздний по
    // (CreatedAt, Id), как в проекции: если под локом нашёлся более поздний пересекающийся план
    // (гонка: объект создан раньше, а в стор попал позже), снимается сам новый. Снятие — гигиена
    // данных: проекция (FeatureStepAccounting.ActivePlans) от исхода гонки не зависит. План с уже
    // существующим вердиктом не трогаем. Вердикт бывает только у закрытой задачи (инвариант
    // Create/Update), поэтому снимаемый незакрытый план заодно закрывается.
    private void InsertWithPlanReplacement(TaskItem task, string ownerId)
    {
        var keys = task.Role == TaskRoles.Plan && task.FeatureId is not null
            ? FeatureStepAccounting.PlanStepKeys(task)
            : null;
        if (keys is not { Count: > 0 })
        {
            InsertIndexed(task);
            return;
        }

        bool changedOthers = false;
        lock (_planLocks.GetOrAdd(task.FeatureId!, _ => new object()))
        {
            var overlapping = OwnerTasks(ownerId)
                .Where(t => t.Role == TaskRoles.Plan
                    && string.Equals(t.FeatureId, task.FeatureId, StringComparison.Ordinal)
                    && t.Verification is null
                    && ReplacesEitherWay(t, task, keys))
                .ToList();
            PlanReplaceInterleaveHook?.Invoke();
            var newer = overlapping.FirstOrDefault(t => IsLaterPlan(t, task));
            if (newer is not null)
                WithdrawPlan(task, newer.Id);
            foreach (var old in overlapping.Where(t => !IsLaterPlan(t, task)))
            {
                WithdrawPlan(old, task.Id);
                changedOthers = true;
            }
            InsertIndexed(task);
        }
        if (changedOthers) ScheduleSave();
    }

    // Замещает ли один из двух планов другой (по PlanReplaces, в сторону более позднего):
    // план-дополнение с одним общим ключом большой план не снимает.
    private static bool ReplacesEitherWay(TaskItem existing, TaskItem created, HashSet<string> createdKeys)
    {
        var existingKeys = FeatureStepAccounting.PlanStepKeys(existing);
        return IsLaterPlan(existing, created)
            ? FeatureStepAccounting.PlanReplaces(existingKeys, createdKeys)
            : FeatureStepAccounting.PlanReplaces(createdKeys, existingKeys);
    }

    private static bool IsLaterPlan(TaskItem a, TaskItem b) =>
        a.CreatedAt != b.CreatedAt ? a.CreatedAt > b.CreatedAt : string.CompareOrdinal(a.Id, b.Id) > 0;

    private void WithdrawPlan(TaskItem plan, string replacedBy)
    {
        var now = DateTime.UtcNow;
        // Смена ключа (Status/CompletedAt) — через мутационный helper: старый ключ снимается
        // тем же свопом, что ставится новый.
        MutateKey(plan, () =>
        {
            if (plan.Status != TaskItemStatus.Done)
            {
                plan.Status = TaskItemStatus.Done;
                plan.CompletedAt = now;
            }
        });
        plan.Verification = new TaskVerification
        {
            VerifiedAt = now,
            Verdict = TaskVerdicts.Withdrawn,
            Notes = $"заменён планом {replacedBy}",
        };
    }

    // Персона-исполнитель имеет смысл только у Claude-исполнения: если задаче назначена
    // персона, принудительно ставим Assignee=Claude (иначе автозапуск планировщиком,
    // завязанный на Assignee==Claude, не подхватит задачу — рассинхрон).
    private static void NormalizePersonaAssignee(TaskItem task)
    {
        if (task.PersonaId is not null) task.Assignee = TaskItemAssignee.Claude;
    }

    // Чтение «Me» (S2b-1, общие проекты): человек-исполнитель задачи — AssigneeUserId,
    // если задан; задачи без него (старые и личные проекты) — владельца (арендатора)
    // проекта: в общем проекте старые задачи мог создать только владелец (Write
    // участника закрыт, пометка плана S2b). Assignee=null читается как Me — прежний
    // дефолт Create. Assignee=Claude — человека-исполнителя нет (null); инвариант
    // «персона ⇒ Claude» (NormalizePersonaAssignee) не трогает: задача с персоной
    // в человеческую ветку не попадает.
    public static string? ResolveMeUserId(TaskItem task) =>
        task.Assignee == TaskItemAssignee.Claude ? null : task.AssigneeUserId ?? task.OwnerId;

    // Инвариант: worktree — дерево репы ПРОЕКТА. У личной задачи (и у задачи, которую сделали
    // личной) хранить путь незачем — исполнитель всё равно стартует в чате вне проекта.
    private static void NormalizeWorktree(TaskItem task)
    {
        if (task.ProjectId is not null) return;
        task.WorktreePath = null;
        task.WorktreeBranch = null;
    }

    // Пустая/пробельная строка запроса = «значение не задано»
    private static string? Trimmed(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();

    // Нормализация списка шагов плана (миноры 5+6): КОПИЯ (входной список не мутируем —
    // вызывающий мог удержать ссылку) + трим StepRef/Title. Trim: «Б1» и « Б1» — один код, не
    // дубль. Дубль stepRef — OrdinalIgnoreCase (после трима) в ValidateFeatureFields: «B1»/«b1»
    // и «Б1»/«б1» — один шаг; Ordinal (не culture) — детерминизм и скорость.
    // null в StepRef/Title оставляем null (не «»): валидатор их ловит (пустой stepRef, null
    // title → 400, а не NRE). null — «не задано» (не менять); пустой список — «снять список».
    private static readonly System.Text.RegularExpressions.Regex ReviewLikeStepRef =
        new("^(R-|QA|FINAL|REV)", System.Text.RegularExpressions.RegexOptions.IgnoreCase
            | System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    private static List<PlannedStep>? NormalizePlanSteps(List<PlannedStep>? steps)
    {
        if (steps is null) return null;
        var copy = new List<PlannedStep>(steps.Count);
        foreach (var s in steps)
        {
            if (s is null) { copy.Add(null!); continue; }
            // «!» — осознанное сохранение null: поля PlannedStep non-nullable по типу,
            // но null — сигнал «не задано», его ловит валидатор (400, а не NRE).
            copy.Add(new PlannedStep
            {
                StepRef = s.StepRef?.Trim()!,
                Title = s.Title?.Trim()!,
                Lane = s.Lane,
                // Трассировка (разрез §1, шаг 2B): ссылки на требования эпика (R1…Rn)
                // сохраняются — план ведёт их в step-задачи при выдаче волны. Копия
                // списка: нормализация не делит его с вызывающим.
                Acceptance = s.Acceptance is null ? null : [.. s.Acceptance],
                Kind = string.IsNullOrWhiteSpace(s.Kind) ? null : s.Kind.Trim(),
            });
        }
        return copy;
    }

    // Инвариант «PlanSteps только у role=plan»: пустой список у НЕ-плана — артефакт (снят/не
    // задан), нормализуем в null, чтобы не держать пустой список там, где его не ждём (без
    // исключений). У плана пустой список — легитимный «снять список» (тест
    // Update_ПланСЯвнымПустымСписком), оставляем не-null.
    private static List<PlannedStep>? NormalizePlanStepsForRole(List<PlannedStep>? steps, string? role) =>
        steps is { Count: 0 } && role != TaskRoles.Plan ? null : steps;

    // Валидация полей фичи (fail-closed, режим «Исполнение фичи»). Проверяет ЭФФЕКТИВНОЕ
    // состояние — то, что окажется на задаче после операции: Create передаёт только что
    // заполненную task, Update — слияние req и текущего состояния. ownerId — владелец задачи;
    // по нему сверяются ВСЕ ссылки (эпик и reviewOf), иначе чужой владелец читал бы разметку.
    // planSteps — эффективный список шагов плана (только у role=plan); enforceReworkReviewOf —
    // проверять ли обязательную связь доработки с ревью (Create — всегда, Update — только если
    // поле reviewOf меняют). roleBefore — роль ДО операции (Create — null, Update — текущая
    // роль задачи); featureIdBefore — фича ДО операции (Create — null, Update — текущая фича
    // задачи): гард role=merge срабатывает при СМЕНЕ роли на merge ИЛИ при переносе merge-задачи
    // в другую фичу. Бросает InvalidOperationException с внятным текстом — вызывающая сторона
    // превращает в 400.
    // Тихо отбрасывать неверное значение нельзя: агент не узнает, что разметка не легла.
    // Причина возврата проверяется только у присланного вердикта: хранимый уже прошёл проверку при записи.
    // Санирование (trim, пусто → null) — здесь, единственная точка для REST и MCP: пробелы вокруг
    // допустимого значения не должны давать разный исход у двух дверей, а «   » — попадать в стор
    private static void EnsureReturnReason(TaskVerification? verification)
    {
        if (verification is null) return;
        verification.ReturnReason = string.IsNullOrWhiteSpace(verification.ReturnReason)
            ? null : verification.ReturnReason.Trim();
        TaskReturnReasons.Validate(verification.Verdict, verification.ReturnReason, verification.Notes);
    }

    // Инвариант §8.4 (доработка ревью d27c643c): Origin вердикта ставит только серверный путь
    // снятия закрытого хвоста (WithdrawMergeTail, FS-XT1) — он не проходит через тело запроса.
    // Из тела обеих дверей (REST и MCP, Create и Update) поле не пишется: любое присланное
    // значение снимается здесь, в той же точке, что санируется ReturnReason. Без этого POST/PUT
    // с origin=merge_tail сохранял бы подделку, а FeatureStepAccounting считал бы её по Origin
    // в stepProgress.withdrawnAtMerge (FeatureStepAccounting.cs:396-401). Хранимый Origin,
    // поставленный сервером, не трогается: Update с Verification=null — «не менять».
    private static void StripOriginFromBody(TaskVerification? verification)
    {
        if (verification is not null) verification.Origin = null;
    }

    // Самоснятие (X3, docs/research/features-simplify-architecture-2026-11.md §8.3–§8.5): шаг уходит
    // из знаменателя только по вердикту, поставленному постановщиком, оркестратором или человеком;
    // исполнитель своего step/rework вердикт «withdrawn» не ставит — продолжение правила
    // «исполнитель не меняет критерии приёмки» (Update). Агентский путь (MCP, REST под сервисным
    // токеном) требует непустых Notes: без причины шаг не снимается, она идёт в журнал витка.
    // Человек — свободно. Роли вне step/rework (виток ревью, план) гард не трогает: ревьюер вправе
    // снять шаг по существу (§8.4 путь 4), снятие плана — не снятие шага (путь 9). Проверяется
    // только НОВЫЙ вердикт из запроса: унаследованный (verification = null) — не постановка.
    // Один предикат для Update и Create (обе двери, MCP и REST), до записи.
    private static void EnsureSelfWithdrawalAllowed(
        string? role, TaskVerification? verification, bool isAgentCall, bool callerIsExecutor)
    {
        if (verification is null || verification.Verdict != TaskVerdicts.Withdrawn) return;
        if (role is not (TaskRoles.Step or TaskRoles.Rework)) return;
        if (callerIsExecutor)
            throw new InvalidOperationException(
                "Снять шаг может постановщик или человек: исполнитель не ставит вердикт «withdrawn» "
                + "на своём step/rework.");
        if (isAgentCall && string.IsNullOrWhiteSpace(verification.Notes))
            throw new InvalidOperationException(
                "Снятие шага/доработки (вердикт «withdrawn») с агентского пути требует причины "
                + "в verification.notes.");
    }

    private void ValidateFeatureFields(
        string? featureId, string? role, string? verdict,
        List<string>? reviewOf, string? personaId, string ownerId,
        List<PlannedStep>? planSteps = null, bool enforceReworkReviewOf = false,
        string? roleBefore = null, string? featureIdBefore = null, bool checkReviewPrefix = true,
        HashSet<string>? legacyStepRefs = null, bool allowServerRoles = false,
        bool staffPlanWriter = false, bool planStepsWritten = false)
    {
        // role — только из списка: внешний путь — TaskRoles.All; серверный (allowServerRoles,
        // доработка P2-1 пункт 4) — расширенный набор AllInternal (серверные роли, interview).
        // Внутренний путь при этом валидируемый: тот же валидатор, только набор шире.
        var allowedRoles = allowServerRoles ? TaskRoles.AllInternal : TaskRoles.All;
        if (role is not null && !allowedRoles.Contains(role))
            throw new InvalidOperationException(
                $"Недопустимая роль фичи «{role}». Допустимые: {string.Join(", ", allowedRoles)}.");

        // P2-2: interview-задачу пишут только серверные пути (RecordInterviewStart/Brief):
        // внешняя дверь не превращает задачу в interview (роли нет в All — отказ выше) и не
        // выводит из interview. Переадресация tasks_complete из ключевого чата обработана
        // раньше в Update (до мутаций и до валидатора) и сюда не доходит.
        if (!allowServerRoles && roleBefore == TaskRoles.Interview)
            throw new InvalidOperationException(
                "Задачу interview пишет только сервер: роль меняется внутренним путём (RecordInterview*).");

        // Привязанная к фиче роль (не feature/cut/plan) обязана указывать на живой эпик:
        // иначе задача «висяк» — роль есть, а фичи нет (fail-closed, шаг 1.2). featureId
        // null для не-привязанных ролей (feature/cut/plan) — валидно, как и раньше.
        if (role is not null && !TaskRoles.FeatureIdOptional.Contains(role) && featureId is null)
            throw new InvalidOperationException(
                $"Роль {role} требует featureId — укажите id эпика фичи.");

        // verdict — только из списка TaskVerdicts
        if (verdict is not null && !TaskVerdicts.All.Contains(verdict))
            throw new InvalidOperationException(
                $"Недопустимый вердикт «{verdict}». Допустимые: {string.Join(", ", TaskVerdicts.All)}.");

        // Эпик фичи не запускается исполнителем: role=feature + personaId — рассинхрон
        // (NormalizePersonaAssignee сделал бы его Claude-задачей, которую можно было запустить).
        if (role == TaskRoles.Feature && personaId is not null)
            throw new InvalidOperationException("Эпик фичи не запускается исполнителем: уберите personaId.");

        // featureId: эпик существует, тот же владелец и Role=feature
        if (featureId is not null)
        {
            var epic = GetById(featureId);
            if (epic is null)
                throw new InvalidOperationException($"Фича не найдена: задача-эпик «{featureId}» не существует.");
            if (epic.OwnerId != ownerId)
                throw new InvalidOperationException("Эпик принадлежит другому владельцу.");
            if (epic.Role != TaskRoles.Feature)
                throw new InvalidOperationException($"Это не эпик фичи: у задачи «{featureId}» роль ≠ feature.");

            // P2-4: plan-задачу штаб-фичи пишет ТОЛЬКО RecordStaffPlan (внутренний путь,
            // staffPlanWriter — публичные двери его не передают). Публичная дверь не может
            // создать/превратить задачу в role=plan у эпика, чей маршрут ведёт план штабом
            // (RoutePlanIsStaff), и не может писать ей PlanSteps. Область гейта — только штабной
            // маршрут: для builtin-full-cycle/fast-track/parallel без поля Executor план по-прежнему
            // заводят задачей; Executor="task" — гейта нет. Дефекты не задеты: автоназначенная
            // роль дефекта qa (CreateInternal, блок «Дефект внутри фичи») сюда не попадает —
            // гейт смотрит только на role=plan.
            if (!staffPlanWriter && role == TaskRoles.Plan && RoutePlanIsStaff(epic.Workflow))
            {
                // Создание (Create: roleBefore=null) и превращение/перенос (роль или фича
                // сменились) — отказ. Правка уже существующей plan-задачи (роль и фича не
                // меняются) не срабатывает: это не запись плана, а редактирование карточки.
                if (roleBefore is null || roleBefore != TaskRoles.Plan || featureIdBefore != featureId)
                    throw new InvalidOperationException(
                        "Plan-задачу штаб-фичи пишет только штаб: план создаёт волна после согласования "
                        + "плана (RecordStaffPlan).");
                // PlanSteps — только через писателя. Пустой список — тоже запись (снятие шагов
                // артефакта), поэтому условие planStepsWritten && planSteps is not null, а не
                // planSteps.Count > 0.
                if (planStepsWritten && planSteps is not null)
                    throw new InvalidOperationException(
                        "PlanSteps plan-задачи штаб-фичи пишет только штаб (RecordStaffPlan): "
                        + "шаги плана — состав артефакта согласованной версии.");
            }

            // role=merge: фича обязана быть Ready — FeatureProjector.IsReadyToMerge: финал принят
            // (Done + accepted/awr, тот же хелпер, что в проекторе) И его снимок (final.Acceptance,
            // R-копии) актуален. Устаревший финал (требования эпика отредактированы после приёмки —
            // R добавлен или текст изменился; фича «История решений», шаг 2) отказывает FinalStaleText
            // (называет, каких R нет в приёмке или чей текст изменился), иначе прежний текст
            // «финал не принят». Гард Ready — для СОЗДАНИЯ и СМЕНЫ роли на merge (roleBefore != merge).
            // Перенос уже существующей merge-задачи в другую фичу запрещён целиком: Done-merge
            // из A в Ready-фичу B объявлял бы B смерженной чужой задачей (MergedAt чужой), а перенос
            // в смерженную тихо открывал её (merged → merge_pending); штатных сценариев переноса нет.
            // Частичный мерж/выкатка куска — без роли, с featureId эпика; «полный мерж без финала»
            // человек оформляет закрытием эпика (правило закрытия даёт merged). Flag обхода не заводим.
            // Update merge-задачи без смены роли И фичи (roleBefore == merge, featureId == featureIdBefore)
            // — гард молчит.
            var becameMerge = roleBefore is null || roleBefore != TaskRoles.Merge;
            var mergeMoved = roleBefore == TaskRoles.Merge && featureId != featureIdBefore;
            if (role == TaskRoles.Merge && mergeMoved)
                throw new InvalidOperationException(
                    "Роль merge привязана к своей фиче: перенос merge-задачи в другую фичу запрещён. "
                    + "Завершённый или частичный мерж оформляйте новой задачей (без роли для куска работы) в нужной фиче.");
            if (role == TaskRoles.Merge && becameMerge)
            {
                var mergeFinal = FeatureFinal(featureId, ownerId);
                if (!FeatureProjector.IsReadyToMerge(epic, mergeFinal))
                {
                    // Устаревший снимок → FinalStaleText (единственный текст отказа об устаревании,
                    // шаг 2 — тот же, что у гейта запуска и диалога мержа); иначе — прежний текст
                    // «финал не принят» (финала нет / не Done / вердикт не accepted).
                    var staleRequirements = FeatureProjector.FinalStaleRequirements(epic, mergeFinal);
                    throw new InvalidOperationException(staleRequirements is not null
                        ? FeatureProjector.FinalStaleText(staleRequirements)
                        : "Фича ещё не готова к мержу: финал не принят. Кусок работы (частичный мерж, выкатка части) "
                          + "заводите без роли, с featureId эпика. Закрыть фичу без финала может человек — закрытием эпика.");
                }
            }
        }

        // P2-4 (доработка): plan-артефакт штаб-фичи привязан к своей фиче. Перенос plan-задачи,
        // которую ПИСАЛ штаб (roleBefore=plan, исходная фича штабная по RoutePlanIsStaff),
        // в другую фичу — в том числе снятие привязки (featureId=null) — запрещён: гейт выше
        // смотрит только на ЦЕЛЕВУЮ фичу, нештабная цель (или её отсутствие) его не запирает,
        // и артефакт уходил бы из-под штабного гейта. Обычные планы (исходная фича не штабная)
        // не запрещены. Внутренний писатель (staffPlanWriter — RecordStaffPlan, включая снятие
        // предшественников) не задет. Проверка до мутаций: отказ оставляет исходную привязку
        // и PlanSteps неизменными. Образец — запрет переноса merge выше.
        if (!staffPlanWriter && roleBefore == TaskRoles.Plan && featureIdBefore != featureId)
        {
            var sourceEpic = featureIdBefore is null ? null : GetById(featureIdBefore);
            if (sourceEpic is not null && RoutePlanIsStaff(sourceEpic.Workflow))
                throw new InvalidOperationException(
                    "Plan-задача штаб-фичи привязана к своей фиче: перенос в другую фичу или "
                    + "снятие привязки запрещены. Новую версию плана пишет штаб (RecordStaffPlan) "
                    + "внутри той же фичи.");
        }

        // reviewOf: каждая ссылка — на задачу той же фичи (featureId) и того же владельца
        if (reviewOf is not null)
        {
            foreach (var refId in reviewOf)
            {
                var target = GetById(refId);
                if (target is null)
                    throw new InvalidOperationException($"reviewOf: задача «{refId}» не найдена.");
                if (target.OwnerId != ownerId)
                    throw new InvalidOperationException($"reviewOf: задача «{refId}» принадлежит другому владельцу.");
                if (target.FeatureId != featureId)
                    throw new InvalidOperationException($"reviewOf: задача «{refId}» из другой фичи.");
            }
        }

        // PlanSteps: допустимы ТОЛЬКО у role=plan (у прочих ролей — 400); у плана — лимиты
        // числа шагов, длины stepRef/title и уникальность stepRef (разрез §2, честный прогресс).
        // Тупик роли (major 3): «role != plan → 400» срабатывал на ЛЮБОМ непустом списке, даже
        // пустом [] — а [] ≠ null, и null в update значит «не менять», поэтому план со списком
        // нельзя было ни перевести в step/rework, ни снять список. Правило: 400 только когда
        // список НЕПУСТОЙ и роль не plan; пустой список — «снять список» (у плана — очищает,
        // у не-плана — no-op). Смена роли с плана разрешена: при переводе на не-план список
        // очищается (см. Update) — иначе план с planSteps застревал бы навсегда.
        if (planSteps is not null && planSteps.Count > 0 && role != TaskRoles.Plan)
            throw new InvalidOperationException(
                "PlanSteps допустимы только у задачи-плана (role=plan).");
        if (planSteps is not null)
        {
            if (planSteps.Count > PlannedStep.MaxSteps)
                throw new InvalidOperationException(
                    $"Слишком много шагов плана: {planSteps.Count} (лимит {PlannedStep.MaxSteps}).");
            // Дубль stepRef — единый сравнитель кодов шагов (FeatureStepAccounting.StepKeyComparer,
            // OrdinalIgnoreCase, после трима, минор 5): «B1»/«b1» и «Б1»/«б1» — один шаг.
            var seen = new HashSet<string>(FeatureStepAccounting.StepKeyComparer);
            foreach (var step in planSteps)
            {
                // Элемент-null из JSON (planSteps:[null]) — внятный 400, а не NRE (major 2)
                if (step is null)
                    throw new InvalidOperationException(
                        "Шаг плана (planSteps) — null: ожидался объект {stepRef, title, lane}.");
                if (string.IsNullOrWhiteSpace(step.StepRef))
                    throw new InvalidOperationException("Код шага плана (stepRef) не может быть пустым.");
                if (step.StepRef.Length > PlannedStep.MaxStepRefLength)
                    throw new InvalidOperationException(
                        $"Код шага плана «{step.StepRef}» длиннее {PlannedStep.MaxStepRefLength} символов.");
                // Title — non-nullable string, но JSON кладёт null; null-title — 400, а не NRE (major 2)
                if (step.Title is null)
                    throw new InvalidOperationException("Название шага плана (title) не может быть null.");
                if (step.Title.Length > PlannedStep.MaxTitleLength)
                    throw new InvalidOperationException(
                        $"Название шага плана «{step.StepRef}» длиннее {PlannedStep.MaxTitleLength} символов.");
                if (!seen.Add(step.StepRef.Trim()))
                    throw new InvalidOperationException($"Дублируется код шага плана «{step.StepRef}».");
                if (step.Kind is not null && !PlannedStep.Kinds.Contains(step.Kind, StringComparer.Ordinal))
                    throw new InvalidOperationException(
                        $"Недопустимый kind «{step.Kind}» у шага плана «{step.StepRef}»: step|review|qa|final.");
                // Ревью/проверка/финал не шаг плана: иначе раздувают знаменатель процента.
                // Префикс проверяем только у вновь присланных шагов (checkReviewPrefix): сохранённый
                // легаси-план без kind не должен становиться нередактируемым и незакрываемым.
                // Шаг, чей stepRef уже был в прежнем плане без kind, при перезаписи остаётся легаси.
                if (checkReviewPrefix && step.IsStep && ReviewLikeStepRef.IsMatch(step.StepRef)
                    && legacyStepRefs?.Contains(step.StepRef.Trim()) != true)
                    throw new InvalidOperationException(
                        $"«{step.StepRef}»: ревью не шаг плана: укажи kind (review|qa|final) или переименуй.");
            }
        }

        // Rework: обязательная связь с ревью/проверкой/финалом той же фичи (fail-closed, §1).
        // Create — всегда; Update — только если поле reviewOf меняют (старые доработки без
        // reviewOf можно править, не трогая связь, и можно привязывать). Цикл reviewOf выше
        // уже проверил существование/владельца/фичу каждой ссылки — здесь только роль цели.
        if (enforceReworkReviewOf && role == TaskRoles.Rework)
        {
            if (reviewOf is null || reviewOf.Count == 0)
                throw new InvalidOperationException(
                    "Доработка (role=rework) обязана ссылаться на ревью/проверку/финал (reviewOf) той же фичи.");
            foreach (var refId in reviewOf)
            {
                var target = GetById(refId);
                if (target is not null
                    && target.Role is not (TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final))
                    throw new InvalidOperationException(
                        $"Доработка (role=rework) ссылается на задачу «{refId}» с ролью «{target.Role}» — "
                        + "ожидался review/qa/final той же фичи.");
            }
        }
    }

    // Глубина цепочки делегирования новой задачи: если её создали из чата, который сам
    // сейчас исполняет родительскую задачу (её LinkedSessionId == sourceSessionId) —
    // глубина родителя + 1; иначе (обычный чат, UI, API) — 0.
    private int ComputeDelegationDepth(string? sourceSessionId) =>
        !string.IsNullOrEmpty(sourceSessionId) && GetBySession(sourceSessionId) is { } parent
            ? parent.DelegationDepth + 1
            : 0;

    // Родительская задача-фича (эпик) по контексту исполнителя: ищем задачу, которую
    // исполняет сессия-источник (тот же поиск, что ComputeDelegationDepth), и поднимаемся
    // к её фиче. executorLaunchedBySessionId — запасной путь: если sourceSessionId не дал
    // результата, пробуем сессию, запустившую исполнителя. null — контекст ложный или отсутствует.
    //
    // В жизни сессия исполняет НЕ эпик (Role=feature), а шаг/ревью/проверку/финал фичи:
    // эпик не запускается исполнителем (гейт 1.4 — role=feature + personaId — отказ).
    // У такой задачи FeatureId указывает на эпик — поднимаемся к нему. Если сама задача —
    // эпик (Role=feature, FeatureId=null), возвращаем её (обход гейта в тестах).
    private TaskItem? FindOwningFeature(string? sourceSessionId, string? executorLaunchedBySessionId, string ownerId)
    {
        TaskItem? candidate = null;
        if (!string.IsNullOrEmpty(sourceSessionId))
            candidate = GetBySession(sourceSessionId);
        if (candidate is null && !string.IsNullOrEmpty(executorLaunchedBySessionId))
            candidate = GetBySession(executorLaunchedBySessionId);
        if (candidate is null) return null;
        if (candidate.OwnerId != ownerId) return null;
        if (candidate.FeatureId is not null) return GetById(candidate.FeatureId);
        return candidate.Role == TaskRoles.Feature ? candidate : null;
    }

    // Финал фичи: тот же выбор, что в проекторе (FeatureProjector.BuildCore:
    // children.LastOrDefault(role=final)) в порядке GetByOwner. null — финала нет.
    // Единая точка правды для гарда role=merge (ValidateFeatureFields) и ComputeState.
    private TaskItem? FeatureFinal(string featureId, string ownerId) =>
        GetByOwner(ownerId)
            .Where(t => t.FeatureId == featureId)
            .LastOrDefault(t => t.Role == TaskRoles.Final);

    // Следующее значение Order для новой задачи владельца — в конец глобального порядка.
    // Внутри колонки относительный порядок сохраняется (сортировка на доске по Order).
    private double NextOrder(string ownerId) =>
        // Кандидаты — из owner-индекса (T2): тот же набор, без полного скана чужих владельцев.
        OwnerTasks(ownerId).Select(t => t.Order).DefaultIfEmpty(0).Max() + 1000;

    // Гейты DefectRules смотрят на ИСХОДНОЕ состояние карточки, а не на переданный
    // переход: kind считается из task (а не req.Kind), а колонка для ревью-гейта — это
    // колонка, в которой карточка ОКАЖЕТСЯ после Update (effectiveColumn: новая из req,
    // иначе — текущая). Раньше оба признака брались из запроса, и обход сводился к
    // паре «kind: "task"» + «status: "done»» либо «repro: {}» без columnId на карточке,
    // уже стоящей в review-колонке.
    // isAgentCall (фикс-волна 4 team-blocker-honest): true для путей, которые приходят
    // ОТ персоны-исполнителя (MCP tools_update/tasks_complete/tags_apply через
    // TasksToolset/WorkspaceToolset). false для HTTP PUT — это человек. Используется
    // ТОЛЬКО гардом против затирания снятой задачи: человек вправе вернуть снятую задачу
    // в работу и снять пометку, а агенту мы обязаны отказать внятно — иначе «200 OK и
    // ничего не изменилось» (находка фикс-волны 4, мутация в TaskManagerTests).
    public const string FeatureCloseDeniedText =
        "Фичу закрывает человек: прямая просьба ассистенту или переводом карточки в «Готово».";

    /// <summary>Отказ закрыть эпик фичи не из чата человека; наследник InvalidOperationException — старые catch-и (400/Deny) его тоже ловят.</summary>
    public sealed class FeatureCloseDeniedException() : InvalidOperationException(FeatureCloseDeniedText);

    public const string FeatureReopenDeniedText =
        "Фичу возобновляет человек: прямая просьба ассистенту или кнопка «Возобновить».";

    /// <summary>Отказ возобновить закрытый эпик фичи не из чата человека; симметричен FeatureCloseDeniedException (дефект df85c799).</summary>
    public sealed class FeatureReopenDeniedException() : InvalidOperationException(FeatureReopenDeniedText);

    // Машинные коды отказа назначить человека-исполнителя (S2b-2a, контракт К9 плана
    // docs/research/shared-projects-plan-v2-2026-10.md). Словарь один на обе двери (REST
    // TasksController, MCP TasksToolset — шаг S2b-2b): по коду фронт решает текст подсказки,
    // поэтому он часть записи задач, а не строчка одного контроллера.
    public const string AssigneeNotMemberCode = "assignee_not_member";
    public const string ReaderNotAssignableCode = "reader_not_assignable";
    public const string PersonTaskNotAssignableCode = "person_task_not_assignable";

    /// <summary>Отказ назначить человека-исполнителя задачи; Code — машинный код ответа 400.
    /// Наследник InvalidOperationException — старые catch-и вызывающих (400/Deny) его тоже ловят.</summary>
    public sealed class TaskAssigneeDeniedException(string code, string message) : InvalidOperationException(message)
    {
        public string Code { get; } = code;
    }

    // tenantOwnerId (S2b-2a) — арендатор проекта задачи (владелец проекта), когда вызывающий
    // его знает: REST-дверь берёт его из ProjectManager по целевому проекту задачи. Он нужен
    // для двух вещей: «назначение на владельца» сравнивается с ним, а не с записью, и ключ
    // записи проектной задачи нормализуется им (см. блок ниже). null — вызывающий проекта не
    // видит (личная задача, внутренний путь): поведение прежнее, фолбэк — OwnerId записи.
    public TaskItem? Update(string id, UpdateTaskRequest req, BoardColumn? effectiveColumn = null,
        bool isAgentCall = false, bool callerIsExecutor = false, bool denyFeatureClose = false,
        bool denyFeatureReopen = false, string? tenantOwnerId = null, string? callerSessionId = null) =>
        UpdateInternal(id, req, effectiveColumn, isAgentCall, callerIsExecutor, denyFeatureClose,
            denyFeatureReopen, tenantOwnerId, callerSessionId, staffPlanWriter: false);

    // Замок закрытия по ключу задачи (B1 CloseRace): два одновременных закрытия одной карточки
    // (Update ∥ tasks_complete через барьер) сериализуются по ключу задачи — состояние
    // перечитывается под замком, поэтому запоздалая запись не восстановит снятый вердикт, а
    // переход в Done пишется в журнал один раз. Ключ — id задачи (образец — _stageDecisionLocks).
    private readonly ConcurrentDictionary<string, Lock> _closeLocks = new(StringComparer.Ordinal);

    // Тестовый шов атомарности (образец — StageDecisionInterleaveHook): внутри замка закрытия,
    // ДО перечитывания состояния. Другой вызов не встанет между чтением и записью — он ждёт
    // этот же замок (прод-путь — null).
    internal Action? CloseInterleaveHook { get; set; }

    // staffPlanWriter (P2-4): внутренний флаг единственного писателя plan-задачи штаб-фичи
    // (WithdrawPreviousStaffPlans из RecordStaffPlan). Публичная дверь Update его не передаёт
    // (fail-closed): гейты withdrawn и planSteps по нему не срабатывают только у внутреннего
    // пути. Метод private — снаружи путь не выставить.
    //
    // Сериализация по эпику (разрез «требования фичи и сходимость» §Конкурентность): изменение R
    // эпика, закрытие финала, смена acceptance финала и правка acceptance ЛЮБОЙ задачи фичи —
    // под одним замком эпика. Решение о замке принято по probe-чтению; тело (UpdateCore) ПОД
    // замком перечитывает задачу из стора — «под защитой заново прочитать состояние»:
    // параллельная синхронизация уже применена, гейты видят последний список, закрытие по
    // устаревшим R невозможно, чистка висящих Covers не пересекается с правками задач.
    // СЕРИАЛИЗУЮТСЯ НЕ ЛЮБЫЕ ПРАВКИ, А несущие Acceptance, закрытие/переоткрытие финала,
    // запись его свидетельств (req.Evidence) и правку R эпика — решение о замке по
    // ЭФФЕКТИВНОЙ привязке (req ?? probe): карта, становящаяся финалом этим же Update,
    // берёт замок эпика (доработка, ревью c7fe451e). Апдейт БЕЗ Acceptance (например,
    // закрытие шага Status=Done) идёт без замка — и безопасен, потому что UpdateCore
    // в этом случае не перезаписывает Acceptance (доработка 3, вердикт af74085c):
    // отставшая запись обратно не откатывает чистку под замком эпика. Evidence финала
    // пишется только когда апдейт его МЕНЯЕТ (доработка 5, дельта-ревью 64806b2c):
    // каждая запись, которая список реально меняет (явные свидетельства, смена
    // acceptance, закрытие/переоткрытие финала), сериализуется тем же замком эпика.
    private TaskItem? UpdateInternal(string id, UpdateTaskRequest req, BoardColumn? effectiveColumn = null,
        bool isAgentCall = false, bool callerIsExecutor = false, bool denyFeatureClose = false,
        bool denyFeatureReopen = false, string? tenantOwnerId = null, string? callerSessionId = null,
        bool staffPlanWriter = false)
    {
        var probe = _tasks.GetValueOrDefault(id);
        if (probe is null) return null;
        Lock? featureLock = null;
        // Привязка «до» мутаций — ЭФФЕКТИВНАЯ (req ?? probe): карта, СТАНОВЯЩАЯСЯ финалом
        // этим же Update (Role/FeatureId в запросе), — тоже операция финала и берёт замок
        // его эпика (доработка, ревью c7fe451e): проекция строится под замком, параллельная
        // правка R эпика не расходит с записью.
        var probeRole = req.Role is null ? probe.Role : Trimmed(req.Role);
        var probeFid = req.FeatureId is null ? probe.FeatureId : Trimmed(req.FeatureId);
        // Изменение R эпика: acceptance самого эпика (ключ замка — собственный id эпика).
        // Запись Evidence КАРТОЧКИ ЭПИКА — тоже под этим замком (доработка 6, дельта-ревью
        // b1b03fcd, major 2): гейт закрытия фичи (EnsureClosable) опирается на свидетельства
        // карточки эпика, а без замка параллельная правка текста R и запись свидетельства
        // оставляли запись по СТАРОМУ тексту критерия — фича закрывалась с устаревшим
        // свидетельством. FeatureId карточки эпика равен null — ветка ниже (probe.FeatureId)
        // её не ловит.
        if (probe.Role == TaskRoles.Feature && (req.Acceptance is not null || req.Evidence is not null))
            featureLock = FeatureRequirementLock(probe.Id);
        // Операции финала: закрытие (переход в Done), ПЕРЕОТКРЫТИЕ (Done → не-Done —
        // fail-closed сброс устаревших свидетельств по свежей проекции, доработка 5),
        // смена acceptance И запись свидетельств — сериализуются с синхронизацией эпика:
        // закрытие перечитывает финал после синхронизации. Evidence — под тем же замком
        // (доработка, ревью c7fe451e): правка финала БЕЗ acceptance и статуса вне замка
        // затирала бы параллельную чистку синхронизацией устаревшей копией списка
        // (свидетельства по удалённым R возвращались бы в стор). С доработки 5
        // (дельта-ревью 64806b2c) UpdateCore пишет Evidence только когда апдейт его
        // меняет; все такие записи (в т.ч. переоткрытие) — под этим замком.
        else if (probeRole == TaskRoles.Final && probeFid is { } finalOpFid
            && (req.Status == TaskItemStatus.Done
                || (probe.Status == TaskItemStatus.Done
                    && req.Status is not null && req.Status != TaskItemStatus.Done)
                || req.Acceptance is not null || req.Evidence is not null))
            featureLock = FeatureRequirementLock(finalOpFid);
        // Правка acceptance ЛЮБОЙ не-финальной задачи фичи (шаг, ревью и др.; доработка R-1,
        // вердикт 8e2e33fd): синхронизация R эпика чистит висящие Covers таких задач
        // (второй проход SyncOpenFinalRequirements) — без замка гонка затирает очистку
        // (входящий список проверен по СТАРОМУ набору R и снова вешает Covers=[удалённый R],
        // следующий Update → 400), либо теряет правку задачи. Тот же замок эпика, порядок
        // «эпик → задача»: захват до мутаций, тело (UpdateCore) под замком перечитывает
        // состояние из стора; обратного захвата нет (тела UpdateCore замок эпика не берут),
        // новых замков нет. Запись EVIDENCE — тоже под замком (доработка 5, дельта-ревью
        // 64806b2c): DropStaleEvidence правки acceptance читает список свидетельств до
        // мутации, и конкурирующая запись свидетельства вне замка затиралась бы устаревшей
        // копией (класс дефекта major 2 — не только у финалов). Под замком — ПРАВКА
        // ACCEPTANCE ИЛИ ЗАПИСЬ EVIDENCE, а не любая правка задачи: апдейты без них замка
        // не берут и в чистку не пересекаются, потому что UpdateCore не перезаписывает
        // Acceptance при req.Acceptance == null (доработка 3, вердикт af74085c) и не
        // трогает Evidence, когда апдейт его не меняет (доработка 5).
        else if ((req.Acceptance is not null || req.Evidence is not null)
            && probe.FeatureId is { } accEditFid)
            featureLock = FeatureRequirementLock(accEditFid);

        // Закрытие (переход в Done) сериализуется по ключу задачи (B1): остальное правка идёт
        // как раньше — закрытие единственная ситуация двух писателей об одной и той же записи.
        // Под замком состояние перечитывается (тело UpdateCore читает задачу своей первой
        // строкой), поэтому запоздалая запись вердикта отклоняется до мутации (B1) и переход
        // в Done записывается в журнал один раз. Замок эпика (выше) берётся СНАРУЖИ, closeLock —
        // внутри него: порядок «эпик → задача» одинаков у всех путей и обратного захвата нет.
        TaskItem? Apply()
        {
            if (req.Status != TaskItemStatus.Done)
                return UpdateCore(id, req, effectiveColumn, isAgentCall, callerIsExecutor,
                    denyFeatureClose, denyFeatureReopen, tenantOwnerId, callerSessionId, staffPlanWriter);
            var closeLock = _closeLocks.GetOrAdd(id, _ => new Lock());
            lock (closeLock)
            {
                CloseInterleaveHook?.Invoke();
                return UpdateCore(id, req, effectiveColumn, isAgentCall, callerIsExecutor,
                    denyFeatureClose, denyFeatureReopen, tenantOwnerId, callerSessionId, staffPlanWriter);
            }
        }

        if (featureLock is null) return Apply();
        lock (featureLock) return Apply();
    }

    private TaskItem? UpdateCore(string id, UpdateTaskRequest req, BoardColumn? effectiveColumn = null,
        bool isAgentCall = false, bool callerIsExecutor = false, bool denyFeatureClose = false,
        bool denyFeatureReopen = false, string? tenantOwnerId = null, string? callerSessionId = null,
        bool staffPlanWriter = false)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        // B1: этап поиска не выносит суждения о коде — ЕДИНСТВЕННАЯ точка до всех гейтов и
        // записей: REST PUT, tasks_update, tasks_complete и внутреннее Update покрыты ею.
        // Присланный вердикт-суждение (accepted/accepted_with_remarks/returned) ОТКЛОНЯЕТСЯ
        // явно до мутации (поправка 13.12 п.3: молча не нормализуем — агент не узнал бы, что
        // разметка не легла); поиск закрывается без вердикта, withdrawn разрешён.
        SearchReviewPair.EnsureNoJudgmentVerdict(task, req.Verification);
        // Тестовый шов атомарности (образец — StaffPlanInterleaveHook): внутри замка эпика,
        // ДО любой мутации правки R эпика. Другой поток (создание/закрытие финала) не
        // вторгается между «прочитал состояние» и «применил правку с синхронизацией» —
        // он ждёт тот же замок.
        if (task.Role == TaskRoles.Feature && req.Acceptance is not null)
            FeatureEditInterleaveHook?.Invoke();
        // Снимок R эпика «до» мутации: список заменяется целиком (task.Acceptance = ...),
        // под мутацию в списки никто не пишет — ссылка надёжный снимок. После применения
        // сравнение по содержимому решает, нужна ли синхронизация открытых финалов.
        var acceptanceBefore = task.Acceptance;
        // Эпик фичи закрывает только человек: чат-исполнитель любой задачи и делегированный ход (вызыватель
        // считает denyFeatureClose) переводить role=feature в Done не вправе. Проверка до мутаций.
        if (denyFeatureClose && task.Role == TaskRoles.Feature
            && req.Status == TaskItemStatus.Done && task.Status != TaskItemStatus.Done)
            throw new FeatureCloseDeniedException();
        // Симметричный гард (дефект df85c799): обратный переход Done → Todo для эпика фичи из чата
        // исполнителя молча отменяет решение человека о закрытии. Предикат вызывающего тот же, что у
        // закрытия (denyFeatureReopen): чат человека проходит. Проверка до мутаций.
        if (denyFeatureReopen && task.Role == TaskRoles.Feature
            && task.Status == TaskItemStatus.Done && req.Status is not null && req.Status != TaskItemStatus.Done)
            throw new FeatureReopenDeniedException();

        // P2-2 (пункт 2): tasks_complete interview-задачи переадресуется в RecordInterviewBrief —
        // бриф пишут только серверные пути (инвариант). Из ключевого чата (LinkedSessionId) —
        // бриф записывается (held, повтор идемпотентен); из чужого чата, из REST-пути без
        // сессии-вызова или с вердиктом проверки — отказ. Проверка ДО мутаций: отказ не
        // оставляет полузаписанного артефакта, а карточка цела.
        if (task.Role == TaskRoles.Interview && req.Status == TaskItemStatus.Done)
        {
            if (req.Verification is not null)
                throw new InvalidOperationException(
                    "Интервью-артефакт закрывается брифом: вердикт проверки ему не назначается.");
            if (string.IsNullOrEmpty(callerSessionId) || callerSessionId != task.LinkedSessionId)
                throw new InvalidOperationException(
                    "Завершить интервью-задачу может только ключевой чат фичи (её LinkedSessionId).");
            return RecordInterviewBrief(task.FeatureId!, req.ResultMarkdown ?? "",
                InterviewBriefOutcomes.Held) ?? task;
        }
        // S-AP (пункт 7): правка результата Done-артефакта, ждущего согласования,
        // отклоняется — сначала возврат на доработку (DecideStageResult returned).
        // Проверка ДО мутаций: карточка цела. Интервью выше уже переадресовано в
        // RecordInterviewBrief (идемпотентный повтор), здесь — plan/design-артефакты.
        if (task.Status == TaskItemStatus.Done
            && task.StageDecision?.State == StageDecisionStates.Pending
            && (req.ResultMarkdown is not null || req.PlanSteps is not null))
            throw new InvalidOperationException(
                "Результат ждёт согласования; верните на доработку.");
        var statusBefore = task.Status;
        // Снимок 6 полей ДО мутации — для журнала фичи (WriteJournalTransitions перед ScheduleSave).
        var before = Capture(task);

        // Запоминаем статус до правки — для фиксации момента завершения (CompletedAt)
        var wasDone = task.Status == TaskItemStatus.Done;

        // Дефект: отказ вычисляется ДО первой мутации — этот метод правит хранимый объект
        // по ссылке, а не копию, поэтому эффективное состояние (что БУДЕТ после применения
        // req) собираем заранее и проверяем DefectRules на нём, не трогая task. Kind берём
        // из task, не из req — иначе дефект обходит гейты переданной сменой вида (находка 1
        // ревью Глеба): клиентский kind=Task на дефекте раньше превращал effective.Kind=Task
        // и снимал все гейты DefectRules, карточка закрывалась без Verification. Вид immutable
        // после создания: присылка req.Kind != task.Kind просто игнорируется (на UI форма
        // редактирования шлёт kind при каждом сохранении — сегмент «Задача / Дефект» легитимный
        // кейс переключения, отдельный коммит на запрет менять вид не заказывался).
        // Бросает InvalidOperationException — вызывающая сторона (контроллер) превращает в 400.

        // Защита от затирания (фикс-волна 4 team-blocker-honest, дефект f3965801): после снятия
        // человеком по карточке блокера поздний tasks_complete не должен переписывать
        // Status/Outcome — иначе задача выглядит штатно выполненной с отчётом исполнителя.
        // Гард применяется ТОЛЬКО к агентскому пути (isAgentCall=true): человек вправе
        // вернуть снятую задачу в работу — перевод из Done в Todo/InProgress снимает
        // пометку DroppedByHumanAt и сохраняет новый статус штатно. На человеческом пути
        // НЕ отказываем внятным 400, а на агентском — обязаны: иначе поздний tasks_complete
        // «молча» глотал Status, а человек не понимал, почему 200 OK и ничего не поменялось
        // (мутация в TaskManagerTests). Гонка неустранима (исполнитель мог писать отчёт в
        // момент снятия), поэтому ResultMarkdown исполнителя дописывается к пометке снятия
        // отдельной строкой, а Status/Outcome/Verification остаются от штаба. Поле — маркер
        // снятия; null — обычная задача, никакой защиты.
        bool humanReturnsToWork = false;
        if (task.DroppedByHumanAt is not null)
        {
            bool triesStatus = req.Status is not null;
            bool triesOutcome = req.Outcome is not null;
            bool triesVerification = req.Verification is not null;
            if (isAgentCall && (triesStatus || triesOutcome || triesVerification))
                throw new InvalidOperationException(
                    $"Задача «{task.Title}» снята человеком: правка статуса/исхода/вердикта " +
                    "заблокирована. Чтобы вернуть задачу в работу, перетащите её в нужную колонку в UI.");
            // Человек возвращает задачу в работу (Status в Todo/InProgress) — снимаем
            // пометку снятия и сохраняем новый статус штатно. Возврат В Done человеком
            // оставляем редким: снятую задачу человек обычно снова делает активной,
            // а закрыть руками — отдельный кейс, и пометка остаётся.
            humanReturnsToWork = !isAgentCall
                && triesStatus && req.Status != TaskItemStatus.Done;
            if (humanReturnsToWork)
                task.DroppedByHumanAt = null;
            if (!humanReturnsToWork)
            {
                req = req with
                {
                    Status = null,
                    Outcome = null,
                    Verification = null,
                    ResultMarkdown = AppendExecutorNote(task.ResultMarkdown, req.ResultMarkdown),
                };
            }
        }

        // Защита вердикта «снят при мерже» (FS-XT1, возврат ревью 786941ae): вердикт с
        // Origin = merge_tail — единственный признак «смержено без ревью» (stepProgress.withdrawnAtMerge,
        // FeatureStepAccounting.cs:447-452) и запись журнала с этим Origin. Обычный Update
        // перестирал его accepted/returned: признак терялся, журнал хранил две противоречивые
        // записи verdict. Гард по образцу DroppedByHumanAt выше: агентскому пути — внятный отказ
        // (иначе «200 OK и ничего не изменилось»), человеческому — вердикт не меняется, остальные
        // поля сохраняются штатно. Переоткрытие (Status извне Done) снимает вердикт общим блоком
        // ниже: шаг возвращается в знаменатель (§8.4 п.13) — это легальный путь, не перетирание.
        if (task.Verification is { Origin: TaskVerificationOrigins.MergeTail } && req.Verification is not null)
        {
            bool reopensMergeTail = req.Status is not null && req.Status != TaskItemStatus.Done;
            if (isAgentCall && !reopensMergeTail)
                throw new InvalidOperationException(
                    $"Задача «{task.Title}» снята при мерже: её вердикт защищён от перетирания. "
                    + "Чтобы вернуть шаг в работу, переоткройте её (status: todo/inProgress).");
            if (!reopensMergeTail)
                req = req with { Verification = null };
        }

        var effective = new TaskItem
        {
            Kind = task.Kind,
            Status = req.Status ?? task.Status,
            Repro = req.Repro ?? task.Repro,
            Verification = req.Verification ?? task.Verification,
            Outcome = req.Outcome ?? task.Outcome,
        };
        DefectRules.EnsureVerificationOnClose(effective);
        DefectRules.EnsureReproOnReview(effective, effectiveColumn);

        // Критерии приёмки и свидетельства: эффективное состояние считаем до мутации (как гейты
        // выше). Чат-исполнитель своей задачи критерии не меняет — иначе гейт обходится удалением
        // критерия; постановщик и человек меняют свободно. Свидетельства добавляют все.
        var newAcceptance = req.Acceptance is null ? null : AcceptanceRules.Normalize(req.Acceptance);
        // Эффективная привязка (req ?? task) считается ЗДЕСЬ, до гейта acceptance: проекция
        // требований финала строится по ней (доработка, ревью c7fe451e) — карта, СТАНОВЯЩАЯСЯ
        // финалом этим же Update (Role+FeatureId), не закрывается без требований эпика.
        // Ниже по этим же признакам идут валидаторы полей фичи.
        var effFeatureId = req.FeatureId is null ? task.FeatureId : Trimmed(req.FeatureId);
        var effRole = req.Role is null ? task.Role : Trimmed(req.Role);
        // R-набор финала защищён (разрез §1): R-критерии финала всегда следуют за эпиком
        // (свежие копии, Covers=[id]) — входящий список меняет только РУЧНУЮ часть. Сравнение
        // исполнителя — тоже по ручной части: клиент без covers (MCP-схема — шаг 2B) пересылает
        // поле целиком (включая эхо R-копий) и не должен получать ложный отказ; подмена R
        // отсечена здесь и изменением не считается.
        // Эпик ищется по ЭФФЕКТИВНОЙ привязке (доработка, ревью c7fe451e): закрытый финал с R1
        // после добавления в эпик R2 не должен закрываться снова по старому снимку — гейт
        // закрывающего вызова собирает актуальную проекцию (свежие копии эпика + ручная
        // часть). Синхронизация при этом закрытые финалы не трогает: исторический снимок
        // до переоткрытия остаётся неизменным (см. SyncOpenFinalRequirements).
        var finalEpic = effRole == TaskRoles.Final && effFeatureId is { } finalUpFid
            ? GetById(finalUpFid)
            : null;
        if (finalEpic is not null && newAcceptance is not null)
            newAcceptance = AcceptanceRules.StripEpicCopies(newAcceptance, finalEpic.Acceptance);
        if (callerIsExecutor && newAcceptance is not null)
        {
            var currentManual = finalEpic is null
                ? task.Acceptance
                : AcceptanceRules.StripEpicCopies(task.Acceptance, finalEpic.Acceptance);
            if (!AcceptanceRules.SameCriteria(newAcceptance, currentManual))
                throw new InvalidOperationException(
                    "Исполнитель не может менять критерии приёмки (acceptance): их задаёт постановщик. " +
                    "Свидетельства по критериям передавайте в evidence.");
        }
        // Эффективный список: у финала — ВСЕГДА актуальная проекция (гейт закрытия и проверка
        // свидетельств видят требования эпика на момент вызова, а не замороженный снимок
        // переоткрытой карты). Ручная часть без входящего списка — хранимый без устаревших
        // R-копий и висящих ссылок: те же два прохода, что у SyncOpenFinalRequirements.
        var effAcceptance = finalEpic is null
            ? (newAcceptance ?? task.Acceptance)
            : AcceptanceRules.AssembleFinal(finalEpic.Acceptance,
                newAcceptance ?? AcceptanceRules.StripDanglingCovers(
                    AcceptanceRules.StripEpicCopies(task.Acceptance, finalEpic.Acceptance),
                    finalEpic.Acceptance));
        // Закрытие финала (доработка, ревью c7fe451e): гейт ниже видит актуальную проекцию
        // (effAcceptance собирается по эффективной привязке); при успехе проекция записывается
        // в карточку (см. запись Acceptance ниже) — снимок закрываемого финала содержит
        // требования, по которым он закрыт.
        bool closingFinal = finalEpic is not null
            && effective.Status == TaskItemStatus.Done && task.Status != TaskItemStatus.Done;
        // Переоткрытие (доработка 5, дельта-ревью 64806b2c): Done → не-Done. Устаревшие
        // свидетельства по актуальной проекции отбрасываются fail-closed — та же семантика,
        // что у синхронизации открытых финалов (смена текста при том же id). Запись при
        // переоткрытии сериализуется замком эпика (UpdateInternal).
        bool reopeningFinal = finalEpic is not null && wasDone
            && effective.Status != TaskItemStatus.Done;
        // Закрытая карточка — иммутабельная историческая пара «снимок Acceptance +
        // свидетельства» (доработка 6, дельта-ревью b1b03fcd, major 1). «Закрытая» = БЫЛА
        // Done и ОСТАЁТСЯ Done после апдейта (доработка 7, дельта-ревью 9a22d903):
        // не-финальная карточка, вышедшая из Done этим же запросом (переоткрытие на
        // Todo/InProgress), под замок не попадает — критерии пересобираются как раньше,
        // правка acceptance в запросе с переоткрытием не теряется молча. Условие НЕ
        // зависит от newAcceptance: клиент без covers пересылает поле acceptance целиком
        // (эхо R-копий — задокументированный контракт, см. выше), и такой апдейт не
        // должен применять к закрытой карточке свежую проекцию эпика: снимок не
        // перезаписывается, свидетельства пишутся по снимку. Пересборка — только
        // closingFinal/переоткрытие (в том числе не-финальное).
        bool immutableClosedPair = wasDone && !reopeningFinal
            && effective.Status == TaskItemStatus.Done;
        // Отказ вместо молчаливого пропуска acceptance у закрытой карточки (доработка 8,
        // находка дубль-финала 5661bfed): входящий acceptance, ОТЛИЧАЮЩИЙСЯ от хранимого,
        // отбрасывался молча — ответ 200, карточка не менялась. Хуже пакет
        // {acceptance: новый, evidence: новый}: текст оставался старый, свидетельство
        // заменялось мержем в снимок — пара «снимок + свидетельства» рассогласована.
        // Для интерфейса это регресс: у закрытой задачи доступна «Изменить», смена
        // «Покрывает» отправляет acceptance — правка терялась без ошибки.
        // Теперь: карточка закрыта (Done, не переоткрыта) и incoming acceptance отличается
        // от хранимого (сравнение по смыслу — SameCriteria, Covers как множества) — отказ
        // целиком (400, контроллер маппит InvalidOperationException в BadRequest) ДО любой
        // записи: ни снимок, ни свидетельства не меняются. Идентичный acceptance
        // (эхо-контракт MCP-клиентов, поле пересылается целиком) — успех, пара не
        // трогается. Для финала сравнение по РУЧНОЙ части: R-копии — проекция эпика,
        // полная эхо-пересылка не даёт ложного отказа (та же семантика, что у гейта
        // исполнителя выше). Переоткрытие (reopeningFinal) и выход из Done этим же
        // запросом под замок не попадают — критерии применяются как раньше.
        if (immutableClosedPair && newAcceptance is not null)
        {
            var storedManual = finalEpic is null
                ? task.Acceptance
                : AcceptanceRules.StripEpicCopies(task.Acceptance, finalEpic.Acceptance);
            if (!AcceptanceRules.SameCriteria(newAcceptance, storedManual))
                throw new InvalidOperationException(
                    "Карточка закрыта: критерии приёмки менять нельзя — сначала переоткройте задачу, " +
                    "затем измените критерии. Идентичный список (эхо сохранённых критериев) допустим.");
        }
        // Свидетельства ПИШУТСЯ только когда апдейт их реально меняет (доработка 5,
        // дельта-ревью 64806b2c, majors 1-2). Триггеры записи: явные свидетельства
        // (req.Evidence), смена критериев (newAcceptance — сброс устаревших по снимок→новый
        // список), закрытие/переоткрытие финала (свежая проекция: устаревшие свидетельства
        // по изменённым/удалённым R отбрасываются, гейт видит проекцию). У задач фичи все
        // триггеры — операции ПОД замком эпика (UpdateInternal), поэтому запись сериализуется
        // с синхронизацией и конкурентными записями свидетельств. Обычная правка
        // (переименование, метки, комментарий) Evidence не трогает: закрытый финал хранит
        // историческую пару «снимок + свидетельства» — применять к ним актуальную
        // проекцию эпика (DropStaleEvidence по изменившемуся тексту R, фильтр осиротевших)
        // значит стирать записи, пока снимок Acceptance не перезаписан (аудит испорчен),
        // а безусловная запись вне замка затирала бы параллельную запись свидетельства
        // устаревшей копией.
        List<AcceptanceEvidence> effEvidence;
        bool evidenceWritten;
        if (req.Evidence is not null)
        {
            evidenceWritten = true;
            if (immutableClosedPair)
            {
                // Явная запись по ЗАКРЫТОЙ карточке (не переоткрытие) — мерж в СНИМОК:
                // историческая пара, без сброса устаревших по актуальной проекции (записи
                // по R, текст которого изменился после закрытия, не стираются); проверка
                // входящих — по критериям, по которым карточка закрывалась. От поля
                // acceptance не зависит (major 1): апдейт с эхо-acceptance пишет по снимку.
                effEvidence = AcceptanceRules.MergeEvidence(task.Evidence, req.Evidence, task.Acceptance);
            }
            else
            {
                effEvidence = AcceptanceRules.MergeEvidence(
                    AcceptanceRules.DropStaleEvidence(task.Evidence, task.Acceptance, effAcceptance),
                    req.Evidence, effAcceptance);
                // Критерий убрали — его свидетельство осиротело и отбрасывается
                effEvidence = effEvidence.Where(e => effAcceptance.Any(c => c.Id == e.CriterionId)).ToList();
            }
        }
        // Иммутабельная пара (major 1) сюда не попадает и не пишет: эхо-acceptance закрытой
        // карточки не применяет свежую проекцию эпика к её свидетельствам.
        else if (!immutableClosedPair && (newAcceptance is not null || closingFinal || reopeningFinal))
        {
            evidenceWritten = true;
            effEvidence = AcceptanceRules.DropStaleEvidence(task.Evidence, task.Acceptance, effAcceptance);
            // Критерий убрали — его свидетельство осиротело и отбрасывается
            effEvidence = effEvidence.Where(e => effAcceptance.Any(c => c.Id == e.CriterionId)).ToList();
        }
        else
        {
            // Обычная правка: Evidence не трогаем (см. выше). Гейт закрытия карточки видит
            // хранимый список — для закрывающегося финала его пересчёт выполнен выше.
            evidenceWritten = false;
            effEvidence = task.Evidence;
        }
        // Эпик фичи закрывается без свидетельств ТОЛЬКО по явной пометке outcome=closedWithoutCheck
        // (автопометки нет); шаги и прочие задачи гейт критериев обойти не могут. Роль берётся из
        // ХРАНИМОЙ задачи (до запроса, ревью 08597a4f, major): «шаг + role=feature + outcome»
        // одним Update не снимает гейт — иначе смена роли в том же запросе обходила бы критерии.
        var epicClosedWithoutCheck = task.Role == TaskRoles.Feature
            && effective.Outcome == DefectOutcome.ClosedWithoutCheck;
        if (effective.Status == TaskItemStatus.Done && task.Status != TaskItemStatus.Done
            && !epicClosedWithoutCheck)
            AcceptanceRules.EnsureClosable(effAcceptance, effEvidence);

        // Фича: fail-closed валидация на ЭФФЕКТИВНОМ состоянии (req ?? task), до мутации.
        // null в req = не менять (берём из task), "" = сбросить (null) — та же семантика,
        // что и при применении полей ниже. (effFeatureId/effRole посчитаны выше, до гейта
        // acceptance: проекция финала строится по них.)
        var effVerdict = (req.Verification ?? task.Verification)?.Verdict;
        var effReviewOf = req.ReviewOf is null ? task.ReviewOf : req.ReviewOf;
        var effPersonaId = req.PersonaId is null ? task.PersonaId : (req.PersonaId == "" ? null : req.PersonaId);
        // Covers (трассировка, разрез §1): ПРИСЛАННЫЙ список критериев сверяется с эпиком
        // эффективной фичи. Хранимый критерии заново не проверяются: закрытый финал после
        // удаления R из эпика сохраняет старую ссылку, и повторная проверка делала бы
        // такой финал неизменяемым. Висячие ссылки ХРАНИМОГО списка остальных задач фичи
        // снимаются при правке эпика (SyncOpenFinalRequirements → StripDanglingCovers),
        // поэтому валидатор остаётся строгим и к входящим спискам.
        ValidateCovers(newAcceptance, effFeatureId, task.OwnerId ?? "");
        var effPlanSteps = req.PlanSteps is null ? task.PlanSteps : NormalizePlanSteps(req.PlanSteps);
        // Тупик роли (major 3): перевод плана на не-план очищает список — эффективный список
        // считаем null, иначе валидатор видел бы «planSteps ≠ null + role ≠ plan» → ложный 400.
        if (task.Role == TaskRoles.Plan && effRole != TaskRoles.Plan)
            effPlanSteps = null;
        // Смена роли плана на не-план И явный НЕПУСТОЙ planSteps в одном запросе — несовместимы:
        // перевод очищает список (выше), поэтому присланный список исчезнет молча (тихая потеря;
        // регресс: до дельты этот ход давал 400 «PlanSteps только у плана»). Отказываем внятным 400:
        // сначала переведите задачу, потом задайте список, либо снимите список пустым []. Пустой []
        // со сменой роли — допустим (снимает), поэтому проверка — только на непустой.
        if (task.Role == TaskRoles.Plan && effRole != TaskRoles.Plan
            && req.PlanSteps is not null && req.PlanSteps.Count > 0)
            throw new InvalidOperationException(
                "Смена роли на не-план и задание planSteps в одном запросе несовместимы: "
                + "сначала переведите задачу, потом задайте список, либо снимите список пустым массивом.");
        // Связь доработки с ревью (enforceReworkReviewOf) проверяем, когда: (а) меняют поле
        // reviewOf, или (б) эффективная роль ТОЛЬКО СЕЙЧАС стала rework (задача раньше не была
        // rework) — иначе агент создаёт step и tasks_update {role:"rework"} обходит гейт (major 1
        // ревью): роль менялась свободно, а гейт срабатывал только при явном reviewOf. Старые
        // доработки без reviewOf можно править, не трогая связь, и можно привязывать: role уже
        // rework и reviewOf не меняют → enforce=false.
        var enforceReworkReviewOf = req.ReviewOf is not null
            || (effRole == TaskRoles.Rework && task.Role != TaskRoles.Rework);
        ValidateFeatureFields(effFeatureId, effRole, effVerdict, effReviewOf, effPersonaId, task.OwnerId ?? "",
            planSteps: effPlanSteps, enforceReworkReviewOf, roleBefore: task.Role, featureIdBefore: task.FeatureId,
            checkReviewPrefix: req.PlanSteps is not null,
            legacyStepRefs: req.PlanSteps is null || task.PlanSteps is null ? null
                : task.PlanSteps.Where(s => s.IsStep && !string.IsNullOrWhiteSpace(s.StepRef))
                    .Select(s => s.StepRef.Trim()).ToHashSet(FeatureStepAccounting.StepKeyComparer),
            staffPlanWriter: staffPlanWriter, planStepsWritten: req.PlanSteps is not null);
        EnsureRoleChangeInRoute(effFeatureId, effRole, req.Lane is null ? task.Lane : Trimmed(req.Lane), task.Role, task.FeatureId);
        if (req.PlanSteps is not null && effPlanSteps is not null) EnsurePlanStepsInRoute(effFeatureId, effPlanSteps);
        EnsureReturnReason(req.Verification);
        // Та же норма на двери Update (major ревью d27c643c: раньше защищался только контроллер):
        // applied ниже — task.Verification = req.Verification, поэтому без снятия сюда подделка
        // уходила в стор и в withdrawnAtMerge. Самоснятие ниже видит вердикт без Origin.
        StripOriginFromBody(req.Verification);
        // Самоснятие (X3): исполнитель своего step/rework «withdrawn» не ставит; агентский снятие —
        // только с Notes. Роль — ЭФФЕКТИВНАЯ (req ?? task): запрос, сделавший задачу шагом в том же
        // ходе, — тоже снятие шага. Только вердикт из req: унаследованный хранимый — не постановка
        // (переоткрытие из Done обнуляет его ниже, путь 13 без изменений).
        EnsureSelfWithdrawalAllowed(effRole, req.Verification, isAgentCall, callerIsExecutor);

        // P2-4: публичные двери не снимают plan-задачу штаб-фичи вердиктом withdrawn —
        // единственный писатель RecordStaffPlan (WithdrawPreviousStaffPlans, staffPlanWriter):
        // новая версия плана снимает прежняя сама. Вердикт берётся ТОЛЬКО из req: унаследованный
        // хранимый — не постановка (образец — EnsureSelfWithdrawalAllowed); переоткрытие из Done
        // обнуляет вердикт общим блоком ниже и сюда не приходит.
        if (!staffPlanWriter && req.Verification?.Verdict == TaskVerdicts.Withdrawn
            && effRole == TaskRoles.Plan && effFeatureId is not null
            && RoutePlanIsStaff(GetById(effFeatureId)?.Workflow))
            throw new InvalidOperationException(
                "Plan-задачу штаб-фичи снимает только штаб: новая версия плана заменяет прежнюю сама "
                + "(RecordStaffPlan).");

        // Человек-исполнитель (S2b-2a): задача с персоной-исполнителем человеку не отдаётся.
        // Назначить человека — значит поставить Assignee=Me (смысл AssigneeUserId — только при
        // Me), а инвариант «персона ⇒ Claude» (NormalizePersonaAssignee) при этом либо
        // нарушался бы, либо персону пришлось бы молча снять: оба варианта меняют исполнение,
        // о котором просил постановщик. Отказ внятным кодом, а не игнор — по правилу
        // ValidateFeatureFields: «тихо отбрасывать неверное значение нельзя». Проверка по
        // ЭФФЕКТИВНОЙ персоне (effPersonaId): запрос «персона + человек» в одном ходе
        // отказывается так же, как уже персонная задача. Снятие исполнителя («») — не
        // назначение: персону не трогает, не отказывается.
        if (Trimmed(req.AssigneeUserId) is not null && effPersonaId is not null)
            throw new TaskAssigneeDeniedException(PersonTaskNotAssignableCode,
                "Задачу с персоной-исполнителем нельзя назначить человеку: исполнение ведёт персона.");

        if (req.Title is not null) task.Title = req.Title;
        if (req.Description is not null) task.Description = req.Description;
        if (req.Status is not null) task.Status = req.Status.Value;
        if (req.Priority is not null) task.Priority = req.Priority.Value;
        // Пустая строка = очистить поле, null = не менять
        var dueBefore = (task.DueDate, task.DueTime, task.ReminderMinutes);
        if (req.DueDate is not null) task.DueDate = req.DueDate == "" ? null : req.DueDate;
        if (req.DueTime is not null) task.DueTime = req.DueTime == "" ? null : req.DueTime;
        // Для int-поля семантика очистки — отрицательное значение (аналог "" у строк)
        if (req.ReminderMinutes is not null)
            task.ReminderMinutes = req.ReminderMinutes < 0 ? null : req.ReminderMinutes;
        // Срок или офсет поменялись — напоминание должно сработать заново
        if (dueBefore != (task.DueDate, task.DueTime, task.ReminderMinutes))
            task.ReminderSentAt = null;
        if (req.Assignee is not null) task.Assignee = req.Assignee;
        // Type=None — убрать повторение (сентинел), null — не менять
        if (req.Recurrence is not null)
        {
            task.Recurrence = req.Recurrence.Type == TaskRecurrenceType.None ? null : req.Recurrence;
            if (task.Recurrence is not null) task.SeriesId ??= task.Id;
        }
        if (req.LinkedSessionId is not null)
            task.LinkedSessionId = req.LinkedSessionId == "" ? null : req.LinkedSessionId;
        // Персона-исполнитель: null = не менять, "" = убрать (как у строковых полей)
        if (req.PersonaId is not null)
            task.PersonaId = req.PersonaId == "" ? null : req.PersonaId;
        // Время жизни чата исполнения: null = не менять, отрицательное = бессрочно, N>=0 = TTL
        if (req.ExecutionExpiresAfterMinutes is not null)
            task.ExecutionExpiresAfterMinutes = req.ExecutionExpiresAfterMinutes < 0 ? null : req.ExecutionExpiresAfterMinutes;
        // Уровень модели: null = не менять, "" (и мусор — его отсекает контроллер) = сбросить
        if (req.ModelTier is not null)
            task.ModelTier = ModelTiers.TryParse(req.ModelTier, out var tier) ? tier : null;
        // Дерево чата-исполнителя: null = не менять, "" (и пробелы) = сбросить
        if (req.WorktreePath is not null) task.WorktreePath = Trimmed(req.WorktreePath);
        if (req.WorktreeBranch is not null) task.WorktreeBranch = Trimmed(req.WorktreeBranch);
        if (req.ExecutorLaunchedBySessionId is not null) task.ExecutorLaunchedBySessionId = Trimmed(req.ExecutorLaunchedBySessionId);
        if (req.ExecutorLaunchedByPersonaId is not null) task.ExecutorLaunchedByPersonaId = Trimmed(req.ExecutorLaunchedByPersonaId);
        // Повторный доклад по уже Done-карточке (расследование 88444536, п.2): второй tasks_complete
        // не должен молча затирать первый итог — новый текст дописывается отдельным датированным
        // блоком (образец — AppendExecutorNote для снятой человеком задачи). Человеческий путь
        // остаётся прямой перезаписью (что вписано в форме UI, то и сохранено); "" — намеренная
        // очистка, как у прочих строковых полей. Путь DroppedByHumanAt исключён: его дописывание
        // уже выполнено выше (подмена req).
        if (req.ResultMarkdown is not null)
            task.ResultMarkdown = wasDone && task.Status == TaskItemStatus.Done && isAgentCall
                && task.DroppedByHumanAt is null && !string.IsNullOrWhiteSpace(req.ResultMarkdown)
                ? AppendCompletionSupplement(task.ResultMarkdown, req.ResultMarkdown)
                : req.ResultMarkdown;
        if (req.LinkedFiles is not null) task.LinkedFiles = req.LinkedFiles;
        if (req.Labels is not null) task.Labels = req.Labels;
        if (req.Order is not null) task.Order = req.Order.Value;
        // Колонка доски: явное значение ("" = сброс на дефолт), иначе — если статус сменили
        // НЕ через доску (columnId не прислали), колонка устаревает → сбрасываем на дефолт категории
        if (req.ColumnId is not null) task.ColumnId = req.ColumnId == "" ? null : req.ColumnId;
        else if (req.Status is not null) task.ColumnId = null;
        if (req.Subtasks is not null)
            task.Subtasks = req.Subtasks.Select(s => new TaskSubtask
            {
                Id = string.IsNullOrEmpty(s.Id) ? Guid.NewGuid().ToString() : s.Id,
                Title = s.Title,
                IsDone = s.IsDone,
            }).ToList();
        // Дефект: вид карточки, шаги воспроизведения и вердикт проверки — null = не менять,
        // объект = задать целиком (частичного обновления Repro/Verification нет: клиент
        // шлёт все поля разом, как и Labels/Subtasks). Kind: смена запрещена выше, поэтому
        // здесь req.Kind либо null, либо равен task.Kind.
        if (req.Repro is not null) task.Repro = req.Repro;
        if (req.Verification is not null) task.Verification = req.Verification;
        if (req.Outcome is not null) task.Outcome = req.Outcome;
        // Acceptance пишется обратно ТОЛЬКО если запрос его меняет (доработка 3, вердикт
        // af74085c, вариант б): при req.Acceptance == null effAcceptance — тот же список,
        // прочитанный в начале метода (до мутаций), и безусловная запись откатывала бы
        // параллельную чистку R эпика (SyncOpenFinalRequirements под замком эпика заменяет
        // поле НОВЫМ списком) — висящие Covers возвращались бы в стор, а следующий Update
        // acceptance давал 400. Правки без Acceptance замком эпика не сериализуются,
        // поэтому откат именно через запись поля устраняется, а не расширением замка.
        // Исключение (доработка, ревью c7fe451e): ЗАКРЫТИЕ финала (closingFinal) пишет
        // актуальную проекцию — снимок закрываемого финала содержит требования эпика, по
        // которым он закрыт (переоткрытый финал после добавления R закрывается со свежей
        // проекцией, а не со старым снимком). Запись идёт ПОД замком эпика (закрытие финала
        // — его операция, UpdateInternal), параллельную синхронизацию не откатывает.
        // Закрытый финал ДО переоткрытия так не перезаписывается: синхронизация его не
        // трогает — исторический снимок остаётся неизменным.
        // ПЕРЕОТКРЫТИЕ финала (reopeningFinal; блокер Б-1 финального ревью e6191f98) пишет
        // проекцию тоже: иначе карточка переоткрытого финала держит СТАРЫЕ R-копии и старые
        // тексты, а постановка перепринятия называет R из снимка (TaskExecutionService
        // читает IsEpicCopy-копии Acceptance карточки) — приёмка изменённого текста
        // проходила бы впустую. Свидетельства при переоткрытии сбрасываются тем же
        // reopeningFinal (DropStaleEvidence): сброшенные показывают, что именно перепринимать.
        // Шов AcceptanceWriteBackInterleaveHook срабатывает ровно на этом пути (см. свойство).
        // Иммутабельная закрытая карточка (major 1, дельта-ревью b1b03fcd): снимок НЕ
        // перезаписывается даже при incoming acceptance — эхо R-копий клиента не применяет
        // к закрытой карточке свежую проекцию эпика. Пересборка снимка — только closingFinal,
        // reopeningFinal и incoming acceptance открытой карточки. Записи у иммутабельной
        // пары нет — окно шва на этом пути не возникает.
        if (!immutableClosedPair)
        {
            if (newAcceptance is not null || closingFinal || reopeningFinal) task.Acceptance = effAcceptance;
            else AcceptanceWriteBackInterleaveHook?.Invoke();
        }
        // Свидетельства пишутся только когда апдейт их реально меняет (доработка 5,
        // дельта-ревью 64806b2c): явные свидетельства, смена acceptance, закрытие/
        // переоткрытие финала. Каждая запись — под замком эпика (UpdateInternal) и
        // сериализуется с синхронизацией (чистка осиротевших по удалённым R) и
        // конкурентными записями свидетельств; обычная правка (переименование, метки,
        // комментарий) историческую пару «снимок + свидетельства» закрытого финала
        // не трогает (см. вычисление effEvidence выше).
        if (evidenceWritten) task.Evidence = effEvidence;
        // Фича (режим «Исполнение фичи»): null = не менять, "" = сбросить (строки);
        // ReviewOf — null = не менять, список = задать целиком; AwaitingHuman* — null = не менять
        var roleBefore = task.Role;
        if (req.FeatureId is not null) task.FeatureId = Trimmed(req.FeatureId);
        if (req.Role is not null) task.Role = Trimmed(req.Role);
        if (req.StepRef is not null) task.StepRef = Trimmed(req.StepRef);
        if (req.Lane is not null) task.Lane = Trimmed(req.Lane);
        if (req.ReviewOf is not null) task.ReviewOf = req.ReviewOf;
        // effPlanSteps уже нормализован (копия + трим) — храним его, не пере-нормализуем;
        // пустой список у не-плана нормализуем в null (инвариант «PlanSteps только у role=plan»).
        if (req.PlanSteps is not null) task.PlanSteps = NormalizePlanStepsForRole(effPlanSteps, effRole);
        // Тупик роли (major 3): перевод плана на не-план очищает список шагов — иначе план с
        // planSteps нельзя было бы перевести в step/rework (валидатор: «PlanSteps только у плана»).
        // Снятие списка явным [] при сохранении роли plan — выше: остаётся пустым списком (не null).
        if (roleBefore == TaskRoles.Plan && effRole != TaskRoles.Plan)
            task.PlanSteps = null;
        // Маркер режима маршрута (M1): переход в role=feature из другой роли ставит маркер по тому
        // же правилу, что Create. У уже-фичи и при уходе из feature не трогаем: снятый маркер вернул
        // бы легаси-фичу на гейт без причины.
        if (roleBefore != TaskRoles.Feature && task.Role == TaskRoles.Feature)
            task.RouteRequired = RouteRequiredFor(task.ProjectId);
        if (req.AwaitingHumanSince is not null) task.AwaitingHumanSince = req.AwaitingHumanSince;
        if (req.AwaitingHumanReason is not null) task.AwaitingHumanReason = Trimmed(req.AwaitingHumanReason);

        // Завершение/переоткрытие: фиксируем дату+время перехода в Done.
        // Первый переход в Done → CompletedAt = сейчас; уход из Done → сброс.
        if (task.Status == TaskItemStatus.Done && !wasDone)
        {
            task.CompletedAt = DateTime.UtcNow;
            // Переход в Done — ожидание человека снято (waiting_cleared в журнале):
            // закрытая задача больше не «ждёт вас». Через публичный ClearAwaitingHuman
            // (боевой вызов, не мёртвый метод); before выравниваем, чтобы финальный
            // WriteJournalTransitions не дублировал waiting_cleared.
            ClearAwaitingHuman(id);
            before.AwaitingHumanSince = null;
            before.AwaitingHumanReason = null;
            // W4-HOLD-B2: закрытие эпика снимает удержание — закрытую фичу нельзя держать
            // на паузе (tasks_complete/PUT без отдельной ручки; hold-ручки сюда не доходят:
            // merged/closed → 409). Поле гасится здесь же — в той же функции перехода в Done.
            // M2 (разрез 6fa30f10 §7): закрытая фича не применяет смену по мандату и не ждёт
            // решения по заявке — активный мандат → revoked, pending-заявка → rejected.
            if (task.Role == TaskRoles.Feature)
            {
                task.Hold = null;
                lock (_workflowLock) ExtinguishRouteChangeMechanismLocked(task);
            }
            // S-AP (пункт 2): общий переход в Done для plan/design-артефактов —
            // ResultVersion++ и решение по этапу маршрута (pending/approved-auto). Бриф
            // интервью инкрементирует версию сам (RecordInterviewBrief, переадресация
            // выше); plan-артефакт штаба рождается с версией (RecordStaffPlan).
            if (task.Role is TaskRoles.Plan or TaskRoles.Design)
            {
                ApplyStageResultVersion(task, bumpVersion: true);
                // SetAwaitingHuman уже записал «waiting» — снимок выравниваем, чтобы
                // финальный WriteJournalTransitions не дублировал его.
                before.AwaitingHumanSince = task.AwaitingHumanSince;
                before.AwaitingHumanReason = task.AwaitingHumanReason;
            }
        }
        else if (task.Status != TaskItemStatus.Done)
        {
            task.CompletedAt = null;
            // Переоткрытие (было Done → стало не-Done): доставленный доклад и результат того хода —
            // атрибуты закрытого цикла. Без их сброса карточка «мёртвая»: ExecuteAsync отказывает
            // перезапуск («Доклад по этой задаче уже доставлен», TaskExecutionService.cs:264), а
            // ClassifyStall возвращает None на первой строке (TaskExecutionService.cs:1892) — карточка
            // открыта, но ни исполняется, ни окликается (расследование 88444536). Переоткрытие для
            // доработки штатно: не запрещаем, снимаем следы цикла (образец здесь же — CompletedAt,
            // Verification ниже).
            if (wasDone)
            {
                task.CompletionDelivered = false;
                // Ф2: отложенная реакция — атрибут закрытого цикла, как CompletionDelivered:
                // переоткрытая задача ждёт новый цикл, а не доставку доклада старого.
                task.ReportReactionPendingAt = null;
                task.ReportReactionPendingReason = null;
                task.ClaudeResult = null;
                // Отказ ревью b6c2bca9 (major 1): отметка запуска сбрасывается вместе с результатом —
                // пара принадлежит закрытому циклу целиком. ClaudeStartedAt без ClaudeResult читается
                // тремя независимыми потребителями как «ход идёт сейчас»: IsTurnRunning
                // (FeatureProjector.cs:1123) и ExecutorStatus «running», IsAwaitingResult
                // (TaskExecutionService.cs:2149), claudeRunning во фронтенде. Переоткрытая карточка
                // оказывалась «идущей»: проектор показывал шаг running в «Сейчас», UI — «AI работает»
                // вместо кнопки «Выполнить», пауза фичи (SetHold, :1406) вешала ложную пометку
                // «остановлен по паузе», сторож застоя был выключен. До нового MarkClaudeStarted
                // карточка честно «не запущена» — ни один потребитель не читает её как идущий ход.
                task.ClaudeStartedAt = null;
                // Та же природа — срок закрытого цикла. С сброшенным ClaudeStartedAt планировщик
                // (ShouldAutoStart, TaskSchedulerService.cs:74: требует ClaudeStartedAt == null и
                // срок наступил) видит обычную «Todo + Claude» карточку с живым сроком и в окне 24 ч
                // автозапускал бы исполнителя на переоткрытой задаче без команды человека (петля
                // доработки: закрыли → переоткрыли → само переисполнилось без указаний к доработке).
                // Поэтому при переоткрытии снимается любой срок закрытого цикла: дата ни с чем не
                // сверяется — «просроченность» оценивается в таймзоне пользователя, а она есть
                // только у планировщика (TaskDueCalculator.ResolveTimeZone, TaskSchedulerService.cs:46),
                // в TaskManager её нет. Срок нового цикла задаётся явно в том же запросе: человек
                // ставит его заново (автозапуск по нему — его команда) или запускает исполнителя явно
                // (tasks_run_executor и кнопка «Выполнить» срока не требуют). Напоминание
                // (ReminderSentAt) этим блоком отдельно не сбрасывается (Н-2): его переоружение —
                // общее правило выше (:925, при явной смене срока в запросе), а снятие здесь
                // происходит после той проверки.
                if (req.DueDate is null)
                {
                    task.DueDate = null;
                    task.DueTime = null;
                }
            }
        }
        // Вердикт и исход дефекта — устаревшая проверка после переоткрытия (образец — CompletedAt)
        if (task.Status != TaskItemStatus.Done)
        {
            task.Verification = null;
            task.Outcome = null;
        }

        // Смена проекта задачи (после блока columnId — колонки старого проекта
        // в новом невалидны, сбрасываем). "" = личная, guid = проект.
        if (req.ProjectId is not null)
        {
            var newPid = req.ProjectId == "" ? null : req.ProjectId;
            if (task.ProjectId != newPid)
            {
                task.ProjectId = newPid;
                task.ColumnId = null;
            }
        }

        // Ключ записи проектной задачи — арендатор проекта (хвост ревью S2b-1, п.2). Фолбэк
        // чтения «Me» (ResolveMeUserId) опирается на OwnerId записи, и он обязан быть
        // владельцем проекта: иначе при открытии записи участникам (S2c) задача, созданная
        // участником, уедет из календаря и выдачи арендатора. Автор при этом не меняется —
        // он в CreatedByUserId. С F2-T1 это уже не no-op в человеческой двери: POST
        // /api/projects/{p}/tasks открыт редактору (WriteContent) и зовёт id арендатора,
        // поэтому запись участника приходит здесь же, под ключом проекта. Остальные точки
        // создания зовут id арендатора и раньше (NoteTaskSync — проект только своего
        // владельца, TeamWave — owner чата, тулсет задач — токен арендатора). Личная задача
        // (ProjectId null) и вызывающий без проекта (tenantOwnerId null) — без изменения.
        if (task.ProjectId is not null && tenantOwnerId is not null && task.OwnerId != tenantOwnerId)
            task.OwnerId = tenantOwnerId;

        // Человек-исполнитель (S2b-2a): null = не менять, "" = снять (обратно к владельцу).
        // id владельца = то же, что снять: «Me» без AssigneeUserId читается как владелец
        // (ResolveMeUserId), отдельного значения «на себя» в записи нет — и старый формат
        // задачи остаётся старым. Назначение участника ставит Assignee=Me: смысл поля —
        // «этот человек исполняет», при Assignee=Claude оно не читается. Членство и роль
        // проверяет дверь (TaskManager проекта не видит): здесь — только применение.
        // Порядок после req.Assignee: явное назначение человека сильнее присланного Assignee
        // (прислать «claude» и id участника в одном запросе — противоречие, исполнитель —
        // человек). Инвариант «персона ⇒ Claude» не ломается: персонная задача отклонена выше.
        if (req.AssigneeUserId is not null)
        {
            var assigneeUser = Trimmed(req.AssigneeUserId);
            var owner = tenantOwnerId ?? task.OwnerId;
            if (assigneeUser is null)
                task.AssigneeUserId = null;
            else if (assigneeUser == owner)
            {
                task.AssigneeUserId = null;
                task.Assignee = TaskItemAssignee.Me;
            }
            else
            {
                task.AssigneeUserId = assigneeUser;
                task.Assignee = TaskItemAssignee.Me;
            }
        }

        // Инвариант «персона ⇒ Claude» — после того как учли и Assignee, и PersonaId
        NormalizePersonaAssignee(task);
        // Инвариант «worktree только у проектной задачи» — после смены проекта выше
        NormalizeWorktree(task);
        // Все ключевые правки (Status/CompletedAt/ProjectId/OwnerId) применены — индекс
        // переставляется одним свопом (T2): старый ключ берёт сам индекс (KeyById), новый —
        // записью ПОД своп-локом (SwapKey): при гонке Update одной задачи тело этого потока
        // могло закончиться раньше чужой мутации полей, и ключ, снятый до входа в лок,
        // опубликовал бы устаревшее состояние (возврат ревью 0689f432). Тело здесь велико,
        // поэтому helper (MutateKey) развёрнут в его хвосте: тот же своп, что у остальных мутаций.
        SwapKey(task);
        task.UpdatedAt = DateTime.UtcNow;
        // §2.2: изменение R эпика синхронизируется с открытыми финалами (под замком эпика —
        // диспетчер UpdateInternal): R-копии следуют за эпиком, свидетельства по изменённым
        // и удалённым R отбрасываются; висящие Covers ручных критериев открытых финалов и
        // остальных задач фичи чистятся (критерий остаётся, ссылка снимается); закрытые
        // финалы не трогаются. Пересылка того же списка (клиенты шлют поля целиком)
        // синхронизацию не запускает.
        if (task.Role == TaskRoles.Feature && req.Acceptance is not null
            && !AcceptanceRules.SameCriteria(task.Acceptance, acceptanceBefore))
            SyncOpenFinalRequirements(task);
        // Журнал фичи: переходы 6 полей (сравниваем ДО/ПОСЛЕ, не на тике SaveNow — см. Б8b).
        WriteJournalTransitions(task, before);
        ScheduleSave();
        // Завершение задачи фиксируем в логе (переход в Done — заметное командное событие)
        // и поднимаем сигнал D для join-а с сигналом R (конец хода) — ровно один раз на переход
        if (task.Status == TaskItemStatus.Done && statusBefore != TaskItemStatus.Done)
        {
            LogTask(task, ProjectEventTypes.TaskCompleted, $"Завершена задача «{task.Title}»");
            TaskCompleted?.Invoke(task);
        }
        return task;
    }

    // ─── Требования фичи: covers и синхронизация открытых финалов ───────────────────────────
    // Разрез «требования фичи и сходимость по ним» §1–§2: требования фичи — Acceptance эпика
    // (id вида R1…Rn); Covers критерия — id требований, которые он закрывает; финал при
    // создании получает копию требований (AcceptanceRules.AssembleFinal, вызывается в Create).

    // Covers (трассировка): каждая ссылка — id требования, то есть Acceptance-критерия эпика
    // задачи. Нет эпика, нет такого критерия, чужой владелец — отказ (fail-closed: ссылки в
    // никуда не несут смысла, а чужая ссылка показала бы ложную сходимость на карточке).
    // Валидатор знает эпик сам (через стор), а не через вызывающего — образец —
    // ValidateFeatureFields. null-список или список без Covers — проверять нечем, no-op.
    private void ValidateCovers(List<AcceptanceCriterion>? criteria, string? featureId, string ownerId)
    {
        if (criteria is null || !criteria.Any(c => c.Covers is { Count: > 0 })) return;
        if (featureId is null)
            throw new InvalidOperationException(
                "covers (покрытие критериев) доступен только задачам внутри фичи: featureId не задан.");
        var epic = GetById(featureId);
        if (epic is null)
            throw new InvalidOperationException($"covers: фича не найдена — задача-эпик «{featureId}» не существует.");
        if (epic.OwnerId != ownerId)
            throw new InvalidOperationException("covers: эпик принадлежит другому владельцу.");
        var known = epic.Acceptance.Select(c => c.Id).ToHashSet(StringComparer.Ordinal);
        foreach (var c in criteria)
            foreach (var r in c.Covers ?? [])
                if (!known.Contains(r))
                    throw new InvalidOperationException(
                        $"covers: неизвестное требование «{r}» (критерий «{c.Id}»): "
                        + "у эпика нет такого критерия приёмки.");
    }

    // Синхронизация открытых финалов после изменения R эпика (§2.2; зовётся под замком эпика
    // из UpdateCore): R-критерии финала — КОПИИ требований эпика (id совпадают, Covers=[id]);
    // смена текста и удаление R отбрасывают свидетельство по нему (DropStaleEvidence) и
    // осиротевшие, новый R добавляется без свидетельства — гейт сходимости не даст закрыть
    // финал без него. Ручные критерии (id не среди R) сохраняются, но их Covers чистятся
    // от исчезнувших R (критерий остаётся, ссылка снимается — доработка 87442d59). Закрытые
    // финалы не трогаются: новая итерация получает новый финал. Пересылка того же списка
    // синхронизацию не запускает (сравнение по содержимому в вызывающем).
    private void SyncOpenFinalRequirements(TaskItem epic)
    {
        var auto = AcceptanceRules.EpicProjection(epic.Acceptance);
        var touched = false;
        foreach (var final in _tasks.Values
                     .Where(t => t.FeatureId == epic.Id && t.Role == TaskRoles.Final
                         && t.Status != TaskItemStatus.Done)
                     .ToList())
        {
            // Ручная часть — без R-копий (текущих и устаревших: модельное свойство
            // AcceptanceCriterion.IsEpicCopy переживает удаление R из эпика) и без
            // висящих ссылок на удалённые R.
            var manual = AcceptanceRules.StripDanglingCovers(
                AcceptanceRules.StripEpicCopies(final.Acceptance, epic.Acceptance), epic.Acceptance);
            var before = final.Acceptance;
            List<AcceptanceCriterion> next = [.. auto, .. manual];
            // Список уже актуален (прежняя синхронизация) — UpdatedAt не двигаем
            if (AcceptanceRules.SameCriteria(next, before)) continue;
            final.Acceptance = next;
            // Свидетельство по изменённому/удалённому R осиротело — отбрасывается (fail-closed,
            // как смена текста критерия в Update); осиротевшие по другим id отсеиваются там же.
            final.Evidence = AcceptanceRules.DropStaleEvidence(final.Evidence, before, next)
                .Where(e => next.Any(c => c.Id == e.CriterionId)).ToList();
            final.UpdatedAt = DateTime.UtcNow;
            touched = true;
        }
        // Чистка висящих Covers у ОСТАЛЬНЫХ задач фичи (шаги, ревью и др.; доработка 87442d59,
        // вердикт R-1): ссылки ручных критериев обязаны указывать на существующие требования —
        // иначе следующий Update acceptance такой задачи получал бы 400 «covers: неизвестное
        // требование». Чистятся независимо от статуса (критерий остаётся, ссылка снимается);
        // закрытые финалы НЕ трогаются — они хранят исторические ссылки (см. ValidateCovers).
        // Список без висящих ссылок StripDanglingCovers возвращает тем же экземпляром —
        // UpdatedAt не двигаем без изменения.
        foreach (var other in _tasks.Values
                     .Where(t => t.FeatureId == epic.Id && t.Role != TaskRoles.Final)
                     .ToList())
        {
            var cleaned = AcceptanceRules.StripDanglingCovers(other.Acceptance, epic.Acceptance);
            if (ReferenceEquals(cleaned, other.Acceptance)) continue;
            other.Acceptance = cleaned;
            other.UpdatedAt = DateTime.UtcNow;
            touched = true;
        }
        if (touched) ScheduleSave();
    }

    // ─── Б1 «Имя ключевого чата = название фичи»: подтверждённое переименование эпика ───────────
    // Одна команда из чата {chatId, featureId, expectedTitle, title} меняет РОВНО одну запись
    // эпика. expectedTitle — оптимистичная версия: при несовпадении с текущим названием запись
    // не идёт (второй из двух одновременных переименований получает Conflict). Проверка и
    // запись — под одним замком: иначе двое с одинаковым ожиданием оба прошли бы проверку и
    // последний молча затёр первого. Рассылка task_changed — забота вызывающего (сервис).
    private readonly Lock _featureTitleLock = new();

    public enum FeatureTitleRenameStatus { Renamed, NotFound, Conflict }

    public sealed record FeatureTitleRenameResult(FeatureTitleRenameStatus Status, TaskItem? Epic);

    public FeatureTitleRenameResult RenameFeatureFromChat(
        string featureId, string expectedTitle, string title, string ownerId)
    {
        lock (_featureTitleLock)
        {
            var epic = GetById(featureId);
            // Чужой/не-эпик — для вызывающего «фичи нет» (существование не различаем).
            if (epic is null || epic.Role != TaskRoles.Feature || epic.OwnerId != ownerId)
                return new(FeatureTitleRenameStatus.NotFound, null);
            if (!string.Equals(epic.Title, expectedTitle, StringComparison.Ordinal))
                return new(FeatureTitleRenameStatus.Conflict, epic);
            var updated = Update(featureId, new UpdateTaskRequest(Title: title), tenantOwnerId: ownerId);
            return updated is null
                ? new(FeatureTitleRenameStatus.NotFound, null)
                : new(FeatureTitleRenameStatus.Renamed, updated);
        }
    }

    // Лок на featureId для снятия закрытого хвоста (FS-XT1): два нажатия «Мерж» сериализуются —
    // второе видит уже снятые вердикты и не пишет ни повторных записей, ни повторного журнала.
    // Отдельный от _planLocks: тот держит пересечение планов, здесь — состав фичи при мерже.
    private readonly ConcurrentDictionary<string, object> _mergeTailLocks = new(StringComparer.Ordinal);

    // Тестовый шов (образец — PlanReplaceInterleaveHook, :528): внутри лока, ПЕРЕД чтением состояния
    // стора — детерминированная точка «между снимком вызывающего (TasksController.MergeFeature) и
    // перепроверкой хвоста»: тест заводит в ней виток ревью на хвостовой шаг. Без окон времени.
    internal Action? MergeTailInterleaveHook { get; set; }

    /// <summary>
    /// Снять закрытый хвост шагов при мерже (разрез §8.3; путь 6 инварианта §8.4): единственный
    /// серверный путь вердикта с Origin = merge_tail — ни REST, ни MCP его не ставят
    /// (StripOriginFromBody). Ключи — только из учёта: заявленные вызывающим перепроверяются под ЭТИМ
    /// ЖЕ замком по свежему проходу FeatureStepAccounting (тот же Build и тот же состав по ролям,
    /// что отдал ключи фронту — FeatureProjector.cs:130): своего предиката «что такое хвост» здесь
    /// нет, как и своего состава цепочек — общий индекс FeatureStepAccounting.IndexChains.
    /// Между снимком контроллера и этим местом ревьюер мог завести виток или поставить вердикт:
    /// цепочка с живым витком или вердиктом уже не закрытый хвост (§8.3: живую работу кнопка не
    /// трогает) — её ключ идёт в NotAppliedKeys, а не в вердикт. Под одним локом на featureId:
    /// - голове цепочки (role=step) каждого подтверждённого ключа — вердикт withdrawn с Notes
    ///   «снят при мерже», Origin = merge_tail, PersonaId = null (снял человек по кнопке мержа);
    /// - незакрытым виткам ревью/проверки/финала, ВСЕ цели которых уходят вместе с хвостом, — тот же
    ///   вердикт, и они закрываются (вердикт бывает только у закрытой задачи; образец — снятие
    ///   плана WithdrawPlan). Хоть одна цель остаётся живой — виток живой, его не трогаем.
    /// Идемпотентен: задача с уже существующим вердиктом не переписывается — повторное нажатие
    /// не даёт второй волны записей; шаг, уже снятый самим этим путём (Origin = merge_tail), —
    /// решение исполнено раньше, оно не «не применено». Незакрытую задачу-шаг не трогаем: вердикт
    /// на открытом шаге незаконен, снять открытый шаг — другой путь (DroppedByHumanAt, решение
    /// человека отдельно). Результат — снятые задачи (по ним вызывающий вещает task_changed) и
    /// ключи, НЕ применённые из-за изменившегося состояния: «не применено» — ответ вызывающему,
    /// а не сбой; при пустом хвосте мерж остаётся прежним путём.
    /// </summary>
    public MergeTailResult WithdrawMergeTail(string featureId, IReadOnlyCollection<string> keys, string ownerId)
    {
        if (keys.Count == 0) return new MergeTailResult([], []);
        var withdrawn = new List<TaskItem>();
        var notApplied = new List<string>();
        lock (_mergeTailLocks.GetOrAdd(featureId, _ => new object()))
        {
            MergeTailInterleaveHook?.Invoke();
            var now = DateTime.UtcNow;
            // Ключи читаются под локом из текущего состояния стора, а не из ответа, который видел
            // вызывающий: первый вызов мог снять их раньше, удалённая задача ключа не даст.
            var wanted = new HashSet<string>(keys, FeatureStepAccounting.StepKeyComparer);

            var featureTasks = OwnerTasks(ownerId)
                .Where(t => string.Equals(t.FeatureId, featureId, StringComparison.Ordinal))
                .ToList();
            var steps = featureTasks.Where(t => t.Role is TaskRoles.Step or TaskRoles.Rework).ToList();
            // B1: тот же учёт, что показал ключи фронту (проектор исключает задачи-поиски из
            // витков) — второй точки правды «какой ревью-виток живой» здесь нет: поиск по
            // явному флагу слепка хвост и снятие не решает.
            var verdictTasks = featureTasks
                .Where(t => t.Role is TaskRoles.Review or TaskRoles.Qa or TaskRoles.Final)
                .Where(t => !SearchReviewPair.IsSearchStage(t))
                .ToList();
            var index = FeatureStepAccounting.IndexChains(steps, verdictTasks);

            // Перепроверка хвоста под тем же замком, где пишется снятие: решает тот же проход учёта,
            // что показал ключи фронту (тот же Build, те же составы по ролям). Ключ, у которого
            // появился живой виток или вердикт, из этого списка выпадает сам — предиката здесь нет.
            var tail = new HashSet<string>(
                FeatureStepAccounting.Build(
                    steps, verdictTasks,
                    featureTasks.Where(t => t.Role == TaskRoles.Plan).ToList(),
                    now, null,
                    featureTasks.Where(t => t.Role == TaskRoles.Merge).ToList()).ClosedTailKeys,
                FeatureStepAccounting.StepKeyComparer);
            tail.IntersectWith(wanted);

            var withdrawnKeys = new HashSet<string>(FeatureStepAccounting.StepKeyComparer);
            foreach (var key in wanted)
            {
                if (!index.MembersByKey.TryGetValue(key, out var members)) { notApplied.Add(key); continue; }
                // Голова цепочки — та же, что в учёте: первый role=step по старту задачи.
                var head = members.OrderBy(FeatureProjector.TaskStart)
                    .FirstOrDefault(t => t.Role == TaskRoles.Step);
                if (head is null || head.Status != TaskItemStatus.Done) { notApplied.Add(key); continue; }
                // Уже снят этим же путём раньше (повторное нажатие «Мерж»): решение исполнено,
                // повтор не даёт ни записи, ни журнала — и не является «не применено».
                if (head.Verification is { Verdict: TaskVerdicts.Withdrawn, Origin: TaskVerificationOrigins.MergeTail })
                    continue;
                if (!tail.Contains(key)) { notApplied.Add(key); continue; }
                if (WithdrawMergeTailVerdict(head, now))
                {
                    withdrawn.Add(head);
                    withdrawnKeys.Add(key);
                }
                else notApplied.Add(key);   // вердикт уже поставлен другим путём — снятие не исполняется
            }

            foreach (var v in index.VerdictById.Values)
            {
                if (v.Status == TaskItemStatus.Done) continue;         // закрытый виток решил сам
                if (v.Verification?.Verdict is not null) continue;      // вердикт уже поставлен
                if (v.ReviewOf is not { Count: > 0 }) continue;         // без связи — не виток цепочки
                var targets = FeatureStepAccounting.ExtractTargetKeys(v, index, [v.Id]);
                // Снимается весь виток или не снимается вовсе: хоть одна цель осталась живой
                // (хвост её не снял) — ревью зван и на неё, снятием хвоста его «мёртвым» не сделать.
                if (targets.Count == 0 || !targets.All(k => withdrawnKeys.Contains(k))) continue;
                if (WithdrawMergeTailVerdict(v, now)) withdrawn.Add(v);
            }
        }
        if (withdrawn.Count > 0) ScheduleSave();
        return new MergeTailResult(withdrawn, notApplied);
    }

    // Вердикт «снят при мерже» (Origin = merge_tail) на задаче: только если своего вердикта ещё
    // нет — иначе это уже решённый шаг/виток, и его причину затирать нельзя (идемпотентность
    // повторного нажатия «Мерж»). Открытый виток закрывается вместе с вердиктом: вердикт у
    // незакрытой задачи незаконен (инвариант Create/Update), тот же порядок, что у снятия плана
    // (WithdrawPlan). Переходы — общий WriteJournalTransitions: status у закрытого витка и
    // verdict с Origin у обеих снятых задач.
    private bool WithdrawMergeTailVerdict(TaskItem t, DateTime now)
    {
        if (t.Verification?.Verdict is not null) return false;
        var before = Capture(t);
        // Закрытие хвостового шага — смена ключа (Status/CompletedAt): через мутационный helper (T2).
        MutateKey(t, () =>
        {
            if (t.Status != TaskItemStatus.Done)
            {
                t.Status = TaskItemStatus.Done;
                t.CompletedAt = now;
            }
        });
        t.Verification = new TaskVerification
        {
            VerifiedAt = now,
            Verdict = TaskVerdicts.Withdrawn,
            Notes = "снят при мерже",
            Origin = TaskVerificationOrigins.MergeTail,
            // Снял человек по кнопке мержа: персоны у снятия нет (тот же смысл, что PersonaId = null
            // на человеческом пути Update).
            PersonaId = null,
        };
        t.UpdatedAt = now;
        WriteJournalTransitions(t, before);
        return true;
    }

    // Записывает результат предгейта шага: sha — коммит, по которому гнали проверки; redKey —
    // отпечаток причины красного (имена красных проверок). На втором красном подряд по той же
    // причине поднимает PregateEscalated. null — задачи нет
    public PregateRecord? RecordPregate(string id, string sha, bool green, string summary, string? redKey, bool nothingApplicable = false)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var record = PregateRules.Next(task.Pregate, sha, green, summary, redKey, DateTime.UtcNow, nothingApplicable);
        task.Pregate = record;
        task.UpdatedAt = DateTime.UtcNow;
        ScheduleSave();
        if (!green && !nothingApplicable && record.RedStreak == PregateRules.MaxRedStreak)
            PregateEscalated?.Invoke(task, $"Предгейт шага «{task.Title}» (id: {task.Id}) красный второй раз подряд по той же причине "
                + $"(коммит {(sha.Length > 8 ? sha[..8] : sha)}). Нужно решение постановщика.\n{summary}");
        return record;
    }

    // Следующий экземпляр регулярной задачи после завершения текущего.
    // Подзадачи копируются со сброшенными галочками; напоминание и правило переносятся.
    // null — серия закончена (Until), нет срока/правила.
    public TaskItem? SpawnNextOccurrence(TaskItem completed)
    {
        if (completed.Recurrence is null || completed.DueDate is null) return null;
        var nextDate = TaskRecurrenceCalculator.NextDueDate(completed.DueDate, completed.Recurrence);
        if (nextDate is null) return null;

        var task = new TaskItem
        {
            ProjectId = completed.ProjectId,
            OwnerId = completed.OwnerId,
            Title = completed.Title,
            Description = completed.Description,
            Priority = completed.Priority,
            DueDate = nextDate,
            DueTime = completed.DueTime,
            ReminderMinutes = completed.ReminderMinutes,
            Assignee = completed.Assignee,
            // Исполнитель-персона переносится в следующий экземпляр — иначе регулярная
            // задача теряла бы персону и падала на обычного Claude (ClaudeStartedAt/
            // ClaudeResult/LinkedSessionId у нового экземпляра дефолтные → отработает заново)
            PersonaId = completed.PersonaId,
            // Постановщик — устойчивый атрибут серии (как PersonaId): без переноса со 2-го
            // экземпляра терялось бы уведомление постановщика. SourceSessionId НЕ переносим —
            // конкретная сессия (как LinkedSessionId) у нового экземпляра начинается заново
            CreatedByPersonaId = completed.CreatedByPersonaId,
            // Человек-исполнитель и автор-человек (S2b-1) — устойчивые атрибуты серии
            // (как PersonaId/CreatedByPersonaId): регулярная задача, поставленная человеком
            // или назначенная участнику, не теряла бы их со 2-го экземпляра — без переноса
            // исполнитель молча падал бы на владельца (чтение Me, ResolveMeUserId).
            AssigneeUserId = completed.AssigneeUserId,
            CreatedByUserId = completed.CreatedByUserId,
            // Глубина делегирования — устойчивый атрибут серии (как CreatedByPersonaId):
            // без переноса регулярная делегированная задача «сбрасывала» бы гард на 2-м экземпляре
            DelegationDepth = completed.DelegationDepth,
            Recurrence = completed.Recurrence,
            SeriesId = completed.SeriesId ?? completed.Id,
            LinkedFiles = [.. completed.LinkedFiles],
            Subtasks = completed.Subtasks.Select(s => new TaskSubtask { Title = s.Title }).ToList(),
            Labels = [.. completed.Labels],
            Order = NextOrder(completed.OwnerId ?? ""),
            // Вид карточки и шаги воспроизведения — устойчивый атрибут серии (как Title):
            // регулярный дефект остаётся дефектом. Verification/Outcome НЕ переносим —
            // это разовый вердикт закрытого экземпляра, новый начинается заново
            Kind = completed.Kind,
            Repro = completed.Repro,
        };
        InsertIndexed(task);
        // Журнал фичи: новый экземпляр — свежая задача (before = дефолт); переходы пишутся,
        // если экземплеру перенесена фича (сегодня FeatureId не копируется → no-op).
        WriteJournalTransitions(task, new TaskTransition { Status = TaskItemStatus.Todo });
        ScheduleSave();
        LogTask(task, ProjectEventTypes.TaskSpawned, $"Создан следующий экземпляр: «{task.Title}»");
        // proactive-уведомление через единый NotificationService (②-2.1) — персистится в центре уведомлений
        if (!string.IsNullOrEmpty(task.PersonaId) && !string.IsNullOrEmpty(task.OwnerId))
        {
            var label = _personas?.GetByIdInternal(task.PersonaId) is { } p
                ? PersonaLabel.Of(p) : null;
            _ = _notif?.SendExecutionEventAsync(task.OwnerId, "",
                label is not null ? $"{label} подготовил следующую задачу" : "Создан следующий экземпляр задачи",
                task.Title, task.ProjectId, task.Id,
                "task_spawned", "Спавн регулярной", TaskUrl.Of(task));
        }
        return task;
    }

    // Отметка планировщика об отправленном напоминании (идемпотентность между тиками и рестартами)
    public TaskItem? MarkReminderSent(string id, DateTime atUtc)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ReminderSentAt = atUtc;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Запуск Claude-исполнителя: связка с сессией + перевод в работу
    public TaskItem? MarkClaudeStarted(string id, string sessionId, DateTime atUtc)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.LinkedSessionId = sessionId;
        task.ClaudeStartedAt = atUtc;
        task.ClaudeResult = null;
        // Пометка «исполнитель встал» снимается ЛЮБЫМ повторным запуском: человек починил
        // ключ и перезапустил — задача не должна остаться «остановленной» навсегда.
        // Если причина не ушла, следующий ход поставит пометку заново.
        task.ExecutorStoppedAt = null;
        task.ExecutorStopReason = null;
        // Отметки страховки «задача осталась в работе» — той же природы: новая попытка
        // получает и своё напоминание, и своё уведомление человеку (по одному на запуск).
        task.ExecutorNudgedAt = null;
        task.ExecutorStaleAlertedAt = null;
        // Запуск состоялся — ожидание устройства закончено
        task.DeviceWaitSince = null;
        task.DeviceWaitReason = null;
        // Исполнитель снова запущен — ожидание человека снято (waiting_cleared в журнале):
        // человек починил/перезапустил, задача больше не «ждёт вас». Через публичный
        // ClearAwaitingHuman (боевой вызов, не мёртвый метод); before выравниваем, чтобы
        // финальный WriteJournalTransitions не дублировал waiting_cleared.
        ClearAwaitingHuman(id);
        before.AwaitingHumanSince = null;
        before.AwaitingHumanReason = null;
        // Перевод в работу — смена ключа Status: через мутационный helper (T2).
        MutateKey(task, () =>
        {
            if (task.Status == TaskItemStatus.Todo) task.Status = TaskItemStatus.InProgress;
        });
        task.UpdatedAt = DateTime.UtcNow;
        // Журнал фичи: started (ClaudeStartedAt) + stop_cleared (ExecutorStoppedAt снят)
        // + waiting_cleared (AwaitingHumanSince снят) + status.
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Исполнитель ждёт устройство локального проекта (ADR-016, план §5): момент постановки в
    // ожидание фиксируется ПЕРВЫМ разом — от него считается потолок, повторные попытки его не
    // сдвигают; причина обновляется (офлайн → «обновите агента»). Статус не трогаем: задача
    // остаётся в todo, запуска не было.
    // Запустивший исполнителя (адресат доклада о завершении); пустые значения сбрасывают поля
    public TaskItem? SetExecutorLauncher(string id, string? sessionId, string? personaId)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ExecutorLaunchedBySessionId = Trimmed(sessionId ?? "");
        task.ExecutorLaunchedByPersonaId = Trimmed(personaId ?? "");
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    public TaskItem? MarkDeviceWait(string id, DateTime atUtc, string? reason)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.DeviceWaitSince ??= atUtc;
        task.DeviceWaitReason = reason;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Ожидание устройства снято без запуска (истёк потолок)
    public TaskItem? ClearDeviceWait(string id)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.DeviceWaitSince = null;
        task.DeviceWaitReason = null;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Все задачи, ждущие устройство (для DeviceOnlineDispatcher: запуск и потолок ожидания)
    public IReadOnlyCollection<TaskItem> GetDeviceWaiting() =>
        _tasks.Values.Where(t => t.DeviceWaitSince is not null && t.Status != TaskItemStatus.Done).ToList();

    // Итог хода Claude-исполнителя (success/error)
    public TaskItem? MarkClaudeResult(string id, string result)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ClaudeResult = result;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Исполнитель встал насовсем (терминальный отказ хода — см. ExecutorStopClassifier):
    // статус НЕ трогаем (доска, фильтры, MCP и напоминания держатся за todo/inProgress/done),
    // пометка живёт отдельными полями и снимается перезапуском (MarkClaudeStarted).
    //
    // Только ТЕРМИНАЛЬНЫЕ причины: пометка означает «работа не идёт, задача ждёт человека»,
    // и восстановимой остановке (обрыв сабагента на середине — его добивают продолжением)
    // здесь места нет. Гард, а не соглашение: пометка видна в UI и гасит задачу для человека.
    public TaskItem? MarkExecutorStopped(string id, DateTime atUtc, string reason)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || !ExecutorStopClassifier.IsTerminal(reason)) return task;
        var before = Capture(task);
        task.ExecutorStoppedAt = atUtc;
        task.ExecutorStopReason = reason;
        // W4-SEAM2 (хвост R-SEAM2 п.1): новая пометка — старое «продолжение уже отправлено»
        // к ней не относится, признак гасится.
        task.HoldResumeDeliveredAt = null;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Снять пометку остановки, только если она стоит ИМЕННО с этой причиной (продолжение
    // чата после «Стоп» снимает interrupted_by_user, но не терминальный отказ вроде 401).
    // null — пометки с такой причиной нет, снимать нечего.
    public TaskItem? ClearExecutorStopped(string id, string reason)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.ExecutorStoppedAt is null || task.ExecutorStopReason != reason) return null;
        var before = Capture(task);
        task.ExecutorStoppedAt = null;
        task.ExecutorStopReason = null;
        // W4-SEAM2: пометки нет — признак доставки продолжения при ней не нужен.
        task.HoldResumeDeliveredAt = null;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // W4-SEAM2 (хвост R-SEAM2 п.1): признак «продолжение этой пометки отправляется/уже
    // отправлено». Ставится ДО доставки в ResumeFeatureTurnsAfterHold: пока доставка в
    // полёте, повторное снятие паузы видит признак и не шлёт продолжение второй раз.
    // Только для пометки feature_held — у других остановок продолжения нет.
    public TaskItem? MarkHoldResumeDelivered(string id)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) return null;
        task.HoldResumeDeliveredAt = DateTime.UtcNow;
        task.UpdatedAt = DateTime.UtcNow;
        ScheduleSave();
        return task;
    }

    // Снять признак: доставка упала — шаг остаётся «на паузе», повторное снятие его
    // подхватит и попробует снова (W4-HOLD-D п.2).
    public TaskItem? ClearHoldResumeDelivered(string id)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.HoldResumeDeliveredAt is null) return null;
        task.HoldResumeDeliveredAt = null;
        task.UpdatedAt = DateTime.UtcNow;
        ScheduleSave();
        return task;
    }

    // W4-HOLD-J (контракт §1 :241): чат прерванного паузой исполнителя исчез (TTL или
    // человек) — пометку feature_held не снимаем, а меняем на терминальную
    // feature_held_expired. ExecutorStoppedAt не двигается: по нему таймлайн паузы
    // scoped'ит interrupted, а шаг перезапускается штатным tasks_run_executor.
    // В журнал фичи пишется stop_expired с новой причиной (R-HOLD-J п.4, контракт §1 :278):
    // момент стопа тот же, дублирующего «stopped» нет.
    public TaskItem? MarkExecutorStopExpired(string id)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.ExecutorStopReason != ExecutorStopClassifier.FeatureHeldReason) return null;
        var before = Capture(task);
        task.ExecutorStopReason = ExecutorStopClassifier.FeatureHeldExpiredReason;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Снятие ожидания человека (аналог ClearExecutorStopped): единственная точка клира
    // AwaitingHumanSince/Reason. В Update null = «без изменения», явного клира там нет;
    // боевые вызовы — старт исполнителя (MarkClaudeStarted) и переход в Done (Update),
    // плюс внешний продюсер «ответ человека», когда появится. Журнал: waiting_cleared
    // (момент мутации, не значение снятого поля).
    public TaskItem? ClearAwaitingHuman(string id)
    {
        lock (_awaitLock)
        {
            var task = _tasks.GetValueOrDefault(id);
            if (task is null || task.AwaitingHumanSince is null) return null;
            var before = Capture(task);
            task.AwaitingHumanSince = null;
            task.AwaitingHumanReason = null;
            task.UpdatedAt = DateTime.UtcNow;
            WriteJournalTransitions(task, before);
            ScheduleSave();
            return task;
        }
    }

    // Снятие ожидания ответом человека (FS-E3b, подписчик AwaitingHumanAnswerSubscriber):
    // снимает, только если ожидание поставлено НЕ ПОЗЖЕ ответа (AwaitingHumanSince <= answeredAt).
    // Гонка «ответ человека / report_up(blocker)» на одну задачу: ожидание, поставленное
    // после ответа, создано не этим ответом — устаревшее событие его не снимает. Решение
    // (сравнение с Since) и запись — под тем же _awaitLock, что set и обычный клир: один
    // writer пары, поэтому между проверкой и записью никто не вставит свежий set.
    // Ожидания нет или оно новее ответа — null, без мутации и без журнала. Остальное —
    // ровно как у ClearAwaitingHuman(id): тот же Capture, тот же waiting_cleared в журнал.
    public TaskItem? ClearAwaitingHuman(string id, DateTime answeredAt)
    {
        lock (_awaitLock)
        {
            var task = _tasks.GetValueOrDefault(id);
            if (task is null || task.AwaitingHumanSince is null) return null;
            if (task.AwaitingHumanSince > answeredAt) return null;
            var before = Capture(task);
            task.AwaitingHumanSince = null;
            task.AwaitingHumanReason = null;
            task.UpdatedAt = DateTime.UtcNow;
            WriteJournalTransitions(task, before);
            ScheduleSave();
            return task;
        }
    }

    // Ответ человека на ожидание через экран этапа (B04): то же снятие, что ClearAwaitingHuman,
    // но запись waiting_cleared несёт текст ответа и автора. Ожидания нет — null, без мутации.
    public TaskItem? AnswerAwaitingHuman(string id, string text, string by)
    {
        lock (_awaitLock)
        {
            var task = _tasks.GetValueOrDefault(id);
            if (task is null || task.AwaitingHumanSince is null) return null;
            var before = Capture(task);
            task.AwaitingHumanSince = null;
            task.AwaitingHumanReason = null;
            task.UpdatedAt = DateTime.UtcNow;
            WriteJournalTransitions(task, before, text, by);
            ScheduleSave();
            return task;
        }
    }

    // Лимит текста «чего ждём от человека» (Reason): 1–120 символов после Trim.
    public const int AwaitingAskMaxLength = 120;

    // Текст отказа для ask или null, если он годен. Единый предикат для MCP-двери и SetAwaitingHuman.
    public static string? AwaitingAskError(string? ask)
    {
        var trimmed = (ask ?? "").Trim();
        if (trimmed.Length == 0) return "awaitingHuman.ask: нужен непустой текст — чего ждём от человека";
        if (trimmed.Length > AwaitingAskMaxLength)
            return $"awaitingHuman.ask: не длиннее {AwaitingAskMaxLength} символов (сейчас {trimmed.Length})";
        return null;
    }

    // Постановка ожидания человека: единственный продюсер — MCP tasks_update (awaitingHuman: {ask}).
    // REST-тела Create/Update поле не принимают ([JsonIgnore]). Since штампует сервер; Since и Reason
    // пишутся парой под _awaitLock (там же клир), поэтому параллельные set/clear не оставляют
    // половинчатого состояния. Повторный set перезаписывает Since и Reason (последний побеждает).
    // Журнал: waiting — по изменению Since в WriteJournalTransitions. null — задача не найдена;
    // невалидный ask — InvalidOperationException (400-семантика, как у прочих гейтов TaskManager).
    public TaskItem? SetAwaitingHuman(string id, string? ask)
    {
        if (AwaitingAskError(ask) is { } error) throw new InvalidOperationException(error);
        lock (_awaitLock)
        {
            var task = _tasks.GetValueOrDefault(id);
            if (task is null) return null;
            var before = Capture(task);
            var now = DateTime.UtcNow;
            task.AwaitingHumanSince = now;
            task.AwaitingHumanReason = ask!.Trim();
            task.UpdatedAt = now;
            WriteJournalTransitions(task, before);
            ScheduleSave();
            return task;
        }
    }

    // Удержание фичи (W4-HOLD-B2, контракт §1): ставят/снимают только ручки человека
    // (сервисный токен отказывает 403 в контроллере; 409 по состояниям — тоже там). Только
    // эпик (role=feature): у дочерних задачи Hold нет. В журнал фичи — ровно одна запись
    // действия: held с reason / hold_cleared с снятым reason (по ней таймлайн считает
    // интервал паузы). Прерывание идущих ходов (W4-HOLD-D): SetHold помечает исполнителей
    // в состоянии running пометкой feature_held — статус не трогает, журнал задачи пишет
    // существующий WriteJournalTransitions («stopped» с причиной feature_held).
    public TaskItem? SetHold(string id, string reason)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.Role != TaskRoles.Feature) return null;
        var now = DateTime.UtcNow;
        // Идемпотентность повторной паузы (W4-HOLD-D2, R-HOLE-D находка 3): тот же reason —
        // без второй записи и без сдвига Since (контракт §1, :212: одна запись на паузу).
        // Другой reason — новая пауза: запись и Since обновляются. Под guard'ом только
        // запись Hold и журнал; цикл пометки — вне guard'а (R-HOLE-D находка 1):
        // повторная пауза с тем же reason обязана пересканировать ходы, начатые после первой.
        if (task.Hold is null || task.Hold.Reason != reason)
        {
            task.Hold = new FeatureHold(reason, now, null, true);
            task.UpdatedAt = now;
            AppendJournal(task.OwnerId ?? "", task.Id, new FeatureJournalEntry
            {
                At = now,
                Kind = "held",
                TaskId = task.Id,
                Reason = reason,
            });
        }
        // W4-HOLD-D (разрез §1): пауза отнимает идущие ходы. «Running» — «ход идёт сейчас»,
        // тот же предикат, что у статуса исполнителя в проекторе (W4-HOLD-D2): «запускался
        // когда-то» не годится — ход, закончившийся результатом, прерывать нечего. Эпик в
        // выборку не входит (FeatureId == null): ключевой чат оркестратора общий для нескольких
        // фич и паузой не прерывается. Уже остановленные по другой причине не трогается —
        // возвращать её пауза не должна. Уже помеченные feature_held пропускаем: их стоп
        // записан этой же паузой, двигать ExecutorStoppedAt нельзя — по нему проектор
        // scoped'ит interrupted на интервал текущей паузы.
        foreach (var t in _tasks.Values)
        {
            if (t.FeatureId != task.Id) continue;
            if (t.ExecutorStopReason == ExecutorStopClassifier.FeatureHeldReason) continue;
            if (!FeatureProjector.IsTurnRunning(t)) continue;
            MarkExecutorStopped(t.Id, now, ExecutorStopClassifier.FeatureHeldReason);
        }
        ScheduleSave();
        return task;
    }

    // Снятие паузы (W4-HOLD-D): только снимает состояние Hold — пометку feature_held НЕ
    // гасит: возврат прерванных шагов в работу (продолжение в тех же сессиях) — отдельный
    // шаг D с проверкой живости чата. Без него снятие паузы оставило бы задачи «остановленными».

    // Замок снятия удержания (Q7-TAIL1, минор 1 вердикта FINAL-Q6): проверка «есть Hold» и
    // его обнуление — одна атомарная секция. Гонка «человек снимает» (DELETE hold →
    // ReleaseFeatureHold) ↔ «очередь снимает голову» (FeatureQueueService → тот же
    // ReleaseFeatureHold): без замка оба видят Hold != null, в журнал идут два hold_cleared,
    // вещание эпика и возобновление ходов делаются дважды. Под замком проигравший видит уже
    // снятый Hold и получает null — дальше работает существующая ветка вызывающего (дефект
    // 06aae1bf): пустые списки без журнала, вещания и возобновления. Разные фичи под одним
    // замком сериализуются на микросекунды: окно гонки микроскопическое, contention редкий.
    private readonly Lock _holdLock = new();

    // Тестовые швы (образец: FeatureQueueService): «замок занят» (вызов встал в ожидание) и
    // точка внутри критической секции (после проверки Hold, перед снятием) — там живёт окно
    // между «посмотрели» и «сделали». В бою null.
    internal Action? ClearHoldContended;
    internal Action? ClearHoldInside;

    public TaskItem? ClearHold(string id, string? by = null)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.Role != TaskRoles.Feature) return null;
        if (!_holdLock.TryEnter())
        {
            ClearHoldContended?.Invoke();
            _holdLock.Enter();
        }
        try
        {
            if (task.Hold is null) return null;
            if (ClearHoldInside is { } hook) hook();
            var reason = task.Hold.Reason;
            task.Hold = null;
            task.UpdatedAt = DateTime.UtcNow;
            AppendJournal(task.OwnerId ?? "", task.Id, new FeatureJournalEntry
            {
                At = DateTime.UtcNow,
                Kind = "hold_cleared",
                TaskId = task.Id,
                Reason = reason,
                By = by,
            });
            ScheduleSave();
            return task;
        }
        finally { _holdLock.Exit(); }
    }

    // FS-O1: молчаливый сдвиг оценки запрещён. Новая оценка, меняющая expectedSteps больше чем на
    // 25 % или etaMinutes больше чем на 50 % от текущей, принимается только с заполненным why.
    // Строго «больше»: ровно на пороге — разрешено. Сравниваются только поля, присутствующие в
    // обеих оценках: новая без поля — не «сдвиг» (оценка и раньше заменялась целиком, п. B3).
    // Наследник InvalidOperationException — старые catch-и вызывающих (400/Deny) его тоже ловят.
    public const string FeatureEstimateShiftText = "сдвиг оценки больше порога — укажи why";

    /// <summary>Отказ записать оценку фичи со сдвигом сверх порога без why (FS-O1).</summary>
    public sealed class FeatureEstimateShiftException() : InvalidOperationException(FeatureEstimateShiftText);

    internal const int ExpectedStepsShiftLimitPercent = 25;
    internal const int EtaMinutesShiftLimitPercent = 50;

    // Сдвиг prev → next за порога и без why — true. Арифметика целочисленная (|Δ|·100 > лимит·prev),
    // ровно на пороге — не сдвиг. why новой оценки нормализован вызывающим (Normalize), проверка
    // защитная.
    internal static bool EstimateShiftExceeds(FeatureEstimate prev, FeatureEstimate next)
    {
        if (!string.IsNullOrWhiteSpace(next.Why)) return false;
        if (prev.ExpectedSteps is { } pe && next.ExpectedSteps is { } ne
            && Math.Abs(ne - pe) * 100 > ExpectedStepsShiftLimitPercent * pe) return true;
        if (prev.EtaMinutes is { } pt && next.EtaMinutes is { } nt
            && Math.Abs(nt - pt) * 100 > EtaMinutesShiftLimitPercent * pt) return true;
        return false;
    }

    // Замок голоса (FS-O1): чтение текущей оценки, сравнение порога и запись Note — одна атомарная
    // секция. Два параллельных tasks_update эпила: второй сравнивается с результатом первого,
    // а не с общим снимком до записи (контраст с проверкой в тулсете до вызова). Отдельный листовой
    // замок: SetFeatureNote не держит его, входя в другой; ScheduleSave берёт свой _saveLock изнутри
    // — порядка «сначала _saveLock, потом _featureNoteLock» нигде нет.
    private readonly Lock _featureNoteLock = new();

    // Тестовые швы (образец: ClearHoldContended/ClearHoldInside): «замок занят» и точка внутри
    // критической секции — окно между «прочитали текущую оценку» и «записали». В бою null.
    internal Action? FeatureNoteContended;
    internal Action? FeatureNoteInside;

    // Снимок учёта фичи для строки журнала estimate_set (FS-O2a): стадия конвейера, состояние
    // плана и счётчики шагов — те же значения, что FeatureStepProgress.PlanState/Accepted/Total
    // (Projector/FeatureStepAccounting.cs) плюс стадия. Считает и передаёт вызывающий (FS-O2b);
    // пока контекста нет — в журнал идут null. Имена полей — как ключи строки журнала.
    public sealed record FeatureEstimateContext(string? Stage, string? PlanState, int? Accepted, int? Total);

    // Голос фичи (волна 6, B3): только эпик (role=feature), иначе null. Пустой текст (после Trim)
    // снимает голос; длиннее FeatureNote.MaxTextLength обрезается. At штампуем здесь, этап и
    // состояние на момент записи передаёт вызывающий из проекции (клиентских значений нет).
    // estimate (макет 2) пишется только вместе с голосом: пустой текст снимает и голос, и оценку.
    // InitialEtaMinutes — один раз, из первой оценки со сроком, записанной при НАРЕЗАННОМ плане
    // (снимок вызывающего planState == "cut", FS-O2b): до нарезки плана оценка не о чём мерить —
    // прежний признак «после старта» (категории running/waiting_you/error/paused) фиксировал базу
    // на первой же оценке после старта, часто до плана, и как база не годился. Без снимка учёта
    // (estimateContext == null — в живых путях это только отсутствие проекции) базовый срок
    // не пишется вовсе.
    // BaselineSteps (FS-PB1) — база плана: знаменатель «было N» для строки «план расширен»
    // (решение Андрея 11.11). Берётся ТОЛЬКО из контекста вызова (estimateContext.Total, нового
    // FeatureProjector.Build здесь нет) и пишется один раз при первой оценке, записанной при
    // НАРЕЗАННОМ или полностью ПРИНЯТОМ плане (planState == "cut" или "done" — окно «cut»
    // закрывается само при accepted == total, FeatureStepAccounting). Фичи без оценки: null.
    // Сдвиг оценки сверх порога без why — отказ
    // (FeatureEstimateShiftException), проверка — под замком записи, против прочитанной там же
    // текущей оценки (FS-O1). Каждая ЗАПИСАННАЯ оценка дописывает в журнал фичи строку
    // estimate_set (FS-O2a): числа оценки + снимок учёта из estimateContext (null — пока
    // вызывающие контекст не передают); голос без оценки строки не пишет.
    public TaskItem? SetFeatureNote(string id, string? text, string? bySessionId, bool byUser,
        string stageAtWrite, string stateAtWrite, FeatureEstimate? estimate = null,
        FeatureEstimateContext? estimateContext = null)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null || task.Role != TaskRoles.Feature) return null;
        if (!_featureNoteLock.TryEnter())
        {
            FeatureNoteContended?.Invoke();
            _featureNoteLock.Enter();
        }
        try
        {
            if (FeatureNoteInside is { } hook) hook();
            if (estimate is not null && task.Note?.Estimate is { } prev && EstimateShiftExceeds(prev, estimate))
                throw new FeatureEstimateShiftException();
            var trimmed = (text ?? "").Trim();
            if (trimmed.Length > FeatureNote.MaxTextLength) trimmed = trimmed[..FeatureNote.MaxTextLength];
            var now = DateTime.UtcNow;
            task.Note = trimmed.Length == 0
                ? null
                : new FeatureNote(trimmed, now, bySessionId, byUser, stageAtWrite, stateAtWrite, estimate);
            // Проверка «ещё не записан» и запись — под одним _featureNoteLock: две первые оценки
            // при cut параллельно дают ровно одну базу (тест ПервыеОценкиПриCut_Параллельно_БазаОдна).
            if (task.Note is not null && task.InitialEtaMinutes is null && estimate?.EtaMinutes is { } eta
                && estimateContext?.PlanState == FeatureStepAccounting.PlanCut)
                task.InitialEtaMinutes = eta;
            // FS-PB1: база плана — отдельная проверка, не надстройка InitialEtaMinutes: оценка только
            // с expectedSteps (без срока) тоже фиксирует базу; без записанной оценки (фичи без
            // оценки) — нет. «cut» или «done» — поправка постановщика 11.11: без «done» база не
            // записалась бы у фичи, чью первую оценку дали после приёмки всех шагов. Записанное
            // значение не меняется никогда. Проверка «базы ещё нет» и запись — под тем же
            // _featureNoteLock: параллельные первые оценки при cut дают ровно одну базу (тест
            // ПервыеОценкиПриCut_Параллельно_БазаОдна_BaselineSteps).
            if (task.Note?.Estimate is not null && task.BaselineSteps is null
                && estimateContext is not null
                && estimateContext.PlanState is FeatureStepAccounting.PlanCut or FeatureStepAccounting.PlanDone
                && estimateContext.Total is > 0)
                task.BaselineSteps = estimateContext.Total;
            // FS-O2a: оценка, которая реально попала в стор, оставляет строку estimate_set
            // (сама оценка перезаписывается — по последней строке честность оценок не проверить).
            // Запись — под тем же _featureNoteLock, что и запись голоса: последняя строка журнала
            // соответствует сохранённой оценке (вне замка окно между «записали голос» и
            // «записали журнал» путает порядок при двух параллельных вызовах). Голос без оценки
            // (пустой текст снимает и оценку) строки не пишет. Сбой журнала голос не откатывает:
            // AppendJournal логирует и идёт дальше (см. :289).
            if (task.Note?.Estimate is { } est)
                AppendJournal(task.OwnerId ?? "", task.Id, new FeatureJournalEntry
                {
                    At = now,
                    Kind = "estimate_set",
                    TaskId = task.Id,
                    ExpectedSteps = est.ExpectedSteps,
                    EtaMinutes = est.EtaMinutes,
                    Stage = estimateContext?.Stage,
                    PlanState = estimateContext?.PlanState,
                    Accepted = estimateContext?.Accepted,
                    Total = estimateContext?.Total,
                });
            task.UpdatedAt = now;
            ScheduleSave();
            return task;
        }
        finally { _featureNoteLock.Exit(); }
    }

    // FeatureHoldException переехал в Core (дефект 79d0fa9a): его бросает и корневой
    // TaskExecutionService — ссылка корня на тип из вертикали ловится Root-сторожем.

    // Эпик фичи задачи — сфера гейта паузы (контракт §1 :170): без фичи, висячий FeatureId
    // (эпик не найден), чужой эпик — null, задача проходит как «без фичи». Owner учитывается
    // только когда его задал вызывающий (ExecuteAsync проверяет владельца до гейта); при
    // неизвестном сфера — по самой ссылке FeatureId.
    private TaskItem? FeatureEpicOf(TaskItem task)
    {
        if (string.IsNullOrEmpty(task.FeatureId)) return null;
        var epic = _tasks.GetValueOrDefault(task.FeatureId);
        if (epic is null || epic.Role != TaskRoles.Feature) return null;
        if (task.OwnerId is not null && epic.OwnerId != task.OwnerId) return null;
        return epic;
    }

    // FeatureHoldGate (W4-HOLD-G, контракт §1 :170): единственный гейт паузы на сервере — отказ
    // запуска исполнителя по задачам фичи с активным Hold. Само правило — в FeatureProjector
    // (HoldAllows/IsPaused, W4-HOLD-G): здесь только текст отказа по причине. Задача без фичи
    // проходит всегда; висячий FeatureId (эпик не найден) — тоже, как задача без фичи: это
    // отдельный дефект трекера, блокировать из-за него работу не надо.
    // Возвращает null — запуск разрешён; иначе текст отказа для точки запуска (контракт :175).
    public string? FeatureHoldRefusal(TaskItem task)
    {
        var epic = FeatureEpicOf(task);
        if (epic is null || FeatureProjector.HoldAllows(task, epic)) return null;
        return FeatureProjector.IsPaused(epic)
            ? "Фича на паузе, снимите паузу на странице фичи."
            : "Фича — черновик, запустите её на странице фичи.";
    }

    // Гейт запуска мержа (фича «История решений», шаг 2; инвариант И-М: ни один путь не запускает
    // мерж, пока финал не принят по текущим требованиям): merge-задача запускается, только когда
    // фича Ready к мержу — FeatureProjector.IsReadyToMerge (финал принят И его снимок, R-копии,
    // содержит все требования эпика с тем же текстом). Устаревший финал (требования эпика
    // отредактированы после приёмки) отказывает FinalStaleText — единственный текст об устаревании;
    // финал не принят → «Финал не принят: мерж преждевременно». Эпик и финал читаются в момент
    // вызова (стор перечитывается): правка требований между первым гейтом и claim видна на повторе
    // в TaskExecutionService. Не merge-задача или нет эпика (висячий FeatureId, чужой эпик —
    // FeatureEpicOf) → null: гейт не мешает остальным. Возвращает null — запуск разрешён.
    public string? FeatureMergeLaunchRefusal(TaskItem task)
    {
        if (task.Role != TaskRoles.Merge) return null;
        var epic = FeatureEpicOf(task);
        if (epic is null) return null;
        var final = FeatureFinal(epic.Id, epic.OwnerId ?? task.OwnerId ?? "");
        if (FeatureProjector.IsReadyToMerge(epic, final)) return null;
        var stale = FeatureProjector.FinalStaleRequirements(epic, final);
        return stale is not null
            ? FeatureProjector.FinalStaleText(stale)
            : "Финал не принят: мерж преждевременно";
    }

    // Роли и вид, которым гейт слияния не мешает (разрез 2 §1.8, одним списком): ревью идёт
    // конвейером по шагу через ReviewOf (временное решение, вопрос Андрею №1 — правится только
    // этот список), rework и consult — не узлы графа, дефект живёт вне маршрута.
    private static readonly string[] MergeGateExemptRoles = [TaskRoles.Review, TaskRoles.Rework, TaskRoles.Consult];

    // Маркер режима маршрута (M1): true — при подключённом сторе с непустым каталогом шаблонов,
    // иначе null (маркера нет): при пустом каталогe подтвердить маршрут нечем, и фича была бы
    // заперта навсегда. Единственные писатели маркера — Create и переход роли в feature (Update);
    // List у стора исключений не бросает (пустой каталог — пустой список).
    private bool? RouteRequiredFor(string? projectId) =>
        _workflows is not null && _workflows.List(projectId).Count > 0 ? true : null;

    // Гейты запуска по маршруту фичи (B3, разрез §5 «Без подтверждения» и разрез 2 §1.8):
    // читают ТОЛЬКО эпик (RouteRequired/Workflow/WorkflowProposal) и слепок task.Stage,
    // шаблон — никогда (И4).
    // Эпик и задачи фичи читаются в момент вызова, а не из снимка на входе в ExecuteAsync:
    // подтверждение маршрута и закрытие предшественника между двумя вызовами видны сразу.
    // Отказ — штатная строка, не исключение. null — запуск разрешён. Эпик без маркера RouteRequired,
    // без Proposal и без Workflow — легаси (фичи до M1 или при пустом каталоге шаблонов), гейтов нет;
    // задача без фичи гейтов не знает вовсе.
    // Гейт на ЗАПУСКЕ: толкач простоя и возобновление идущего исполнителя сюда не заходят.
    public string? FeatureRouteLaunchRefusal(TaskItem task)
    {
        var epic = FeatureEpicOf(task);
        if (epic is null) return null;

        // Гейт подтверждения: фича в режиме маршрута (маркер M1) или с предложением рекомендателя,
        // но без подтверждённого человеком маршрута
        if (epic.Workflow is null && (epic.RouteRequired == true || epic.WorkflowProposal is not null))
            return task.Role == TaskRoles.Consult
                ? null
                : "маршрут фичи не подтверждён — подтвердите его на странице фичи";

        // Гейты согласования и слияния: обеим нужен маршрут, слепок этапа задачи и
        // не-освобождённая роль (rework/consult/дефекты — как у гейта слияния, §1.8).
        if (epic.Workflow is not { } route
            || task.Stage is not { } stage
            || MergeGateExemptRoles.Contains(task.Role) || task.Kind == TaskKind.Defect)
            return null;

        // Состав фичи — под владельцем эпика: индекс не держит записей без владельца (T2),
        // поэтому эпик без OwnerId — легаси-запись (стор до per-owner), и его фича пуста
        // для гейта: отказ «ветка не начата» (оговорка хвоста ревью X-1.4, поведение
        // зафиксировано тестом в TaskManagerReviewTailsTests).
        var featureTasks = OwnerTasks(epic.OwnerId).Where(t => t.FeatureId == epic.Id).ToList();

        // Гейт согласования (S-AP, пункт 3): для ЛЮБОГО числа родителей (не только ≥2):
        // если у родителя-этапа Approval задан ЯВНО true и последняя версия его артефакта
        // не approved — запуск ждёт решения человека. Проверка по СЫРОМУ полю маршрута
        // (StageGates.IsApprovalExplicit): старый маршрут без поля гейта не получает
        // (легаси-поведение). Артефакт — последняя Done-задача фичи этого этапа
        // (ResultVersion); артефакта нет — этап ещё не дал результат, ветку закрывает
        // гейт слияния ниже.
        foreach (var parentId in stage.After)
        {
            var parentStage = route.Stages.FirstOrDefault(s => s.Id == parentId);
            if (parentStage is null || !StageGates.IsApprovalExplicit(parentStage)) continue;
            var artifact = featureTasks
                .Where(t => t.Stage?.StageId == parentId
                    && t.Status == TaskItemStatus.Done && t.ResultVersion is not null)
                .OrderByDescending(t => t.ResultVersion).ThenByDescending(t => t.CreatedAt)
                .FirstOrDefault();
            if (artifact is null
                || artifact.StageDecision?.State == StageDecisionStates.Approved) continue;
            return $"этап «{parentStage.Title}» ждёт согласования человеком (v{artifact.ResultVersion})";
        }

        // Гейт слияния: узел с ≥2 предшественниками ждёт их все
        if (stage.After.Count < 2) return null;
        var states = WorkflowGraph.States(route.Stages, featureTasks);
        foreach (var parent in stage.After)
        {
            if (!states.TryGetValue(parent, out var state)) continue;
            if (state == WorkflowGraph.StageStates.Done) continue;
            var started = featureTasks.Any(t => t.Stage?.StageId == parent);
            return started
                ? $"ветка «{parent}» не завершена: узел слияния ждёт все предшественники"
                : $"ветка «{parent}» не начата; если она не нужна — обновите маршрут фичи";
        }
        return null;
    }

    // «Фича задачи на паузе» — та же сфера, что у гейта запуска (W4-HOLD-I, контракт §1 :179,
    // :183): сторож зависших и пробуждения по докладам читают это перед действием. Черновик —
    // не пауза: его задачи подготовки живут как раньше.
    public bool FeatureIsPaused(TaskItem task) =>
        FeatureEpicOf(task) is { } epic && FeatureProjector.IsPaused(epic);

    // Пометка снятия человеком по карточке блокера (волна 1 team-blocker-honest, дефект
    // f3965801): ставится штабом в DropSubtaskAsync после Update(Status=Done). С этого
    // момента TaskManager.Update не меняет Status/Outcome, а ResultMarkdown исполнителя
    // дописывается отдельной строкой — иначе поздний tasks_complete затирал бы пометку
    // снятия штатным отчётом (находка живой приёмки). UpdatedAt двигаем, чтобы пометка
    // всплыла наверх списка и человек не потерял факт.
    public TaskItem? MarkDroppedByHuman(string id, DateTime atUtc)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return task;
        var before = Capture(task);
        task.DroppedByHumanAt = atUtc;
        task.UpdatedAt = DateTime.UtcNow;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Страховка «ход кончился, а задача не закрыта»: отметка отправленного напоминания
    // исполнителю (nudge) либо уведомления человеку (alert). Как у MarkReminderSent, UpdatedAt
    // НЕ двигаем: тишину чата-исполнителя страховка считает в том числе от UpdatedAt задачи —
    // сдвиг им же оттягивал бы собственный порог, и второй шаг никогда бы не наступил.
    public TaskItem? MarkExecutorNudged(string id, DateTime atUtc)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ExecutorNudgedAt = atUtc;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    public TaskItem? MarkExecutorStaleAlerted(string id, DateTime atUtc)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ExecutorStaleAlertedAt = atUtc;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // CAS: атомарно проверяет и занимает флаг доставки завершения — join двух независимых
    // сигналов (R/D) в TaskExecutionService.TryDeliverCompletionAsync может прийти из двух
    // потоков почти одновременно (SignalR-колбэк хода vs HTTP PUT tasks_complete), но
    // доставить доклад нужно ровно один раз. true — вызывающий занял флаг первым (доставляет),
    // false — уже занят (пропуск). Save — ВНЕ лока: не завязываемся на реентрантность
    // System.Threading.Lock (Save берёт тот же _saveLock).
    // persistNow (S1): замок реакции сдачи step/rework обязан пережить рестарт до её
    // отправки — иначе окно W3 (флаг в памяти, реакция ушла, tasks.json не записан) даёт
    // повторную реакцию после падения. Флаг ставится под _saveLock, Flush берёт тот же лок
    // сам — поэтому вызывается ВНЕ его (как существующий Flush у маршрута, см. ConfirmWorkflow).
    public bool TryMarkCompletionDelivered(string id, bool persistNow = false)
    {
        bool claimed;
        var before = default(TaskTransition);
        TaskItem? task = null;
        lock (_saveLock)
        {
            task = _tasks.GetValueOrDefault(id);
            if (task is null || task.CompletionDelivered) return false;
            before = Capture(task);
            task.CompletionDelivered = true;
            claimed = true;
        }
        if (task is not null) WriteJournalTransitions(task, before);
        ScheduleSave();
        if (persistNow) Flush();
        return claimed;
    }

    // Ф2 orchestrator-guard: пометка «реакция на доклад отложена» (task.ReportReactionPendingAt).
    // Ставится в ReportToDelegatorAsync для причины feature_paused: карточка доклада остаётся,
    // ход постановщика не поднимался, и при снятии паузы реакция обязана случиться. Снимается
    // доставкой в карточке снятия паузы (Take), переоткрытием из Done (Update) и прямым ходом
    // при гонке «пауза снялась до записи» (ClearReportReactionPending).
    public TaskItem? MarkReportReactionPending(string id, string reason)
    {
        var task = _tasks.GetValueOrDefault(id);
        if (task is null) return null;
        var before = Capture(task);
        task.ReportReactionPendingAt = DateTime.UtcNow;
        task.ReportReactionPendingReason = reason;
        WriteJournalTransitions(task, before);
        ScheduleSave();
        return task;
    }

    // Атомарный Take: возвращает задачи фичи владельца с живой пометкой и снимает её.
    // Результат — ReportReactionTake (Core/Models): задача + ИСХОДНАЯ причина пометки
    // (Take снимает поля с задачи, поэтому причина едет рядом — S2).
    // Второй вызов получает пусто (CAS) — два параллельных снятия паузы называют доклад
    // ровно в одной карточке снятия. Под тем же _saveLock, что TryMarkCompletionDelivered;
    // журнал и Save — вне лока (Lock не реентерабелен, Save берёт тот же _saveLock).
    // reasons (S2) — необязательный фильтр по причинам пометки: снятие паузы
    // (ResumeFeatureTurnsAfterHold) передаёт ТОЛЬКО feature_paused — снятие паузы при ещё
    // стоящем AwaitingHuman не будит оркестратора по сдачам, ждущим человека; шаг 0
    // будильника не передаёт ничего (берёт все причины). Причина null (легаси-записи до
    // поля) трактуется как feature_paused.
    // Шов перед локом — барьер двух параллельных снятий в тестах (гонка Take); в проде null.
    internal Func<Task>? ReportReactionTakeInterleaveHook { get; set; }
    public async Task<IReadOnlyList<ReportReactionTake>> TakeReportReactionsPending(
        string featureId, string ownerId, IReadOnlySet<string>? reasons = null)
    {
        if (ReportReactionTakeInterleaveHook is { } hook) await hook();
        var taken = new List<ReportReactionTake>();
        var snapshots = new List<(TaskItem Task, TaskTransition Snapshot)>();
        lock (_saveLock)
        {
            foreach (var t in _tasks.Values)
            {
                if (t.FeatureId != featureId || t.OwnerId != ownerId || t.ReportReactionPendingAt is null) continue;
                var reason = t.ReportReactionPendingReason ?? DelegatorReportReasonCodes.FeaturePaused;
                if (reasons is not null && !reasons.Contains(reason)) continue;
                taken.Add(new ReportReactionTake(t, reason));
                snapshots.Add((t, Capture(t)));
                t.ReportReactionPendingAt = null;
                t.ReportReactionPendingReason = null;
            }
        }
        foreach (var (t, s) in snapshots) WriteJournalTransitions(t, s);
        if (taken.Count > 0) ScheduleSave();
        return taken;
    }

    // Вернуть пометку: карточка снятия паузы не ушла (нет ключевого чата, пауза встала
    // заново, доставка сорвалась) — шаг остаётся с отложенной реакцией, повторное снятие
    // паузы подхватит его снова.
    public void RestoreReportReactionPending(IReadOnlyCollection<string> ids, string reason)
    {
        if (ids.Count == 0) return;
        var restored = new List<(TaskItem Task, TaskTransition Snapshot)>();
        lock (_saveLock)
        {
            foreach (var id in ids)
            {
                var t = _tasks.GetValueOrDefault(id);
                if (t is null || t.ReportReactionPendingAt is not null) continue;
                restored.Add((t, Capture(t)));
                t.ReportReactionPendingAt = DateTime.UtcNow;
                t.ReportReactionPendingReason = reason;
            }
        }
        foreach (var (t, s) in restored) WriteJournalTransitions(t, s);
        if (restored.Count > 0) ScheduleSave();
    }

    // Снять свою пометку (одна задача): пауза снялась между проверкой FeatureIsPaused и
    // записью пометки в ReportToDelegatorAsync — снятие паузы уже прошло с пустым Take,
    // поэтому реакция уйдёт штатным ходом, пометка не нужна. Атомарно с Take (общий _saveLock).
    public bool ClearReportReactionPending(string id)
    {
        bool cleared = false;
        TaskItem? task = null;
        var before = default(TaskTransition);
        lock (_saveLock)
        {
            task = _tasks.GetValueOrDefault(id);
            if (task is not null && task.ReportReactionPendingAt is not null)
            {
                before = Capture(task);
                task.ReportReactionPendingAt = null;
                task.ReportReactionPendingReason = null;
                cleared = true;
            }
        }
        if (task is not null && cleared)
        {
            WriteJournalTransitions(task, before);
            ScheduleSave();
        }
        return cleared;
    }

    // Тестовый шов (образец — IndexSwapInterleaveHook): вызывается внутри атома удаления
    // (_saveLock + _indexLock) между снятием из индекса и снятием из словаря —
    // детерминированная точка окна «индекс уже чист, записи в словаре ещё нет» для теста
    // порядка (X-1.5). Чужой своп индекса в это окно не входит: все публикации идут через
    // _indexLock, а его держит атом удаления; тест ставит свою мутацию в окно только сам,
    // через этот шов. В проде всегда null.
    internal Action? DeleteRemoveInterleaveHook { get; set; }

    public bool Delete(string id)
    {
        TaskItem? task = null;
        // TryRemove и запись в _deletedIds — под _saveLock, одним атомом с снимком flush:
        // удаление не должно просочиться между снимком и гашением _deletedIds — иначе id
        // навсегда останется в страховочном cold и воскреснет при следующей загрузке.
        lock (_saveLock)
        {
            // Снятие из индекса и из словаря — один атом под _indexLock, индекс первым
            // (хвост ревью X-1.5 + доработка X-1, возврат ревью 8f163365). Порядок «индекс
            // первым» закрывает читателя: при обратном порядке читатель, взявший старый
            // снимок в окне между снятиями, нашёл бы id в индексе без записи — ложное
            // предупреждение ResolveIds. Атом закрывает мутатора: без _indexLock в это окно
            // попадал конкурентный Update — его SwapKey ставил ключ записи, которую Delete
            // ещё не убрал, и TryRemove оставлял этот ключ сиротой (постоянный призрак).
            // Поздний своп (после TryRemove) гасит проверка идентичности в SwapKey.
            lock (_indexLock)
            {
                DropKey(id);
                DeleteRemoveInterleaveHook?.Invoke();
                _tasks.TryRemove(id, out task);
            }
            if (task is not null)
                _deletedIds.Add(id);
        }
        if (task is null) return false;
        // Каскад: эпик фичи, удалённый по id, уносит файл её журнала.
        DeleteJournalFor(task);
        ScheduleSave();
        LogTask(task, ProjectEventTypes.TaskDeleted, $"Удалена задача «{task.Title}»");
        RaiseTaskDeleted(task);
        return true;
    }

    private void RaiseTaskDeleted(TaskItem task)
    {
        try { TaskDeleted?.Invoke(task); }
        catch (Exception ex) { _log?.LogError(ex, "Подписчик TaskDeleted упал на задаче {TaskId}", task.Id); }
    }

    // Зачистка при удалении проекта
    public IReadOnlyCollection<string> DeleteByProject(string projectId)
    {
        List<TaskItem> removed;
        // Тот же атом, что у Delete: снять с диска и записать в _deletedIds под одним _saveLock.
        lock (_saveLock)
        {
            // Кандидаты — из project-индекса (T2): прежний набор без полного скана стора.
            removed = ProjectTasks(projectId);
            // Тот же атом, что у Delete: под _indexLock, индекс первым, затем словарь
            // (хвост ревью X-1.5 + доработка X-1).
            lock (_indexLock)
            {
                foreach (var t in removed)
                {
                    DropKey(t.Id);
                    _tasks.TryRemove(t.Id, out _);
                    _deletedIds.Add(t.Id);
                }
            }
        }
        foreach (var t in removed)
            // Каскад: эпик фичи, удалённый вместе с проектом, уносит файл её журнала.
            DeleteJournalFor(t);
        if (removed.Count > 0) ScheduleSave();
        foreach (var t in removed) RaiseTaskDeleted(t);
        return removed.Select(t => t.Id).ToList();
    }

    private void Load()
    {
        // Опции чтения НЕ трогаем и энкодер сюда не тянем: он влияет только на запись.
        // Файл, написанный прежним форматом (с отступами и \uXXXX), — валидный JSON, и
        // этот же парсер читает его без единой правки. Миграции формата нет и не нужно:
        // первая же запись перепишет файл компактно.
        var options = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
        var hot = JsonFileStore.Load<List<TaskItem>>(_storePath, options);
        var cold = JsonFileStore.Load<List<TaskItem>>(_coldStorePath, options);
        if (hot is null && cold is null) return;

        // Union, hot-wins: id в обоих файлах — знак, что прошлый flush оборвался между
        // фазами (страховочный cold уже записан, hot ещё нет). Истинна горячая запись;
        // холодную копию в словарь не берём — она доживает на диске до первого flush
        // (reconcile с ним же и снимается).
        var nowUtc = DateTime.UtcNow;
        var splitNeeded = false;
        if (hot is not null)
            foreach (var t in hot)
            {
                _tasks[t.Id] = t;
                _writtenHotIds.Add(t.Id);
                // cold-классифицированная в горячем файле: легаси-стор без разделения
                if (!IsHot(t, nowUtc)) splitNeeded = true;
            }
        if (cold is not null)
            foreach (var t in cold)
            {
                _writtenColdIds.Add(t.Id);
                _tasks.TryAdd(t.Id, t);
                if (IsHot(t, nowUtc)) splitNeeded = true; // переоткрытая, оставшаяся в архиве
            }

        // Загрузка стора — смена содержимого (D2): то, что легло из файлов, отличается от
        // пустого корпуса, с которым начал конструктор. Пустой стор (оба файла отсутствуют)
        // сюда не доходит — early-return выше: там содержимого нет, счётчик не трогается.
        Interlocked.Increment(ref _contentRevision);
        // Индекс строится после union hot/cold (T2): один полный проход по загруженному
        // словарию — ровно тот корпус, который видят читатели. Дальше индекс ведётся
        // только мутационными helper'ами; MigrateOrders ключей не меняет.
        lock (_indexLock) Volatile.Write(ref _index, BuildFullIndex(1));

        // Учёт начинается с того, что реально на диске; содержимое cold считается записанным
        // «сейчас»: любая правка после загрузки имеет более поздний UpdatedAt и поднимет
        // перезапись архива.
        _coldWrittenAtUtc = nowUtc;

        // Reconcile до мутаций: загруженное состояние не соответствует разделению —
        // помечаем стор грязным, первый же flush (таймер или явный) приведёт его в порядок,
        // не смешивая с мутациями.
        if (splitNeeded) ScheduleSave();
        MigrateOrders();
    }

    // Одноразовая миграция Order: задачам с Order == 0 (созданным до появления доски)
    // присваиваем возрастающие значения (шаг 1000) в текущем порядке сортировки —
    // чтобы на доске не было «смешанных нулей». Выполняется на владельца.
    private void MigrateOrders()
    {
        var changed = false;
        foreach (var group in _tasks.Values.GroupBy(t => t.OwnerId))
        {
            var unset = group.Where(t => t.Order == 0)
                .OrderBy(t => t.DueDate ?? "9999").ThenBy(t => t.CreatedAt).ToList();
            if (unset.Count == 0) continue;
            var baseOrder = group.Select(t => t.Order).Where(o => o != 0).DefaultIfEmpty(0).Max();
            // Снимки 6 полей ДО мутации — для журнала фичи (Order не отслеживается → no-op).
            var befores = unset.Select(Capture).ToList();
            for (var i = 0; i < unset.Count; i++)
            {
                unset[i].Order = baseOrder + (i + 1) * 1000;
                WriteJournalTransitions(unset[i], befores[i]);
            }
            changed = true;
        }
        // OrderMoved без смены UpdatedAt (намеренно): для учёта cold это смена содержимого,
        // сигнал поднимаем явно.
        if (changed) _coldContentDirty = true;
        if (changed) ScheduleSave();
    }

    // ─── In-memory индекс: механизм (волна 2, T2) ──────────────────────────────
    // Индексный ключ записи: ровно те поля, по которым индекс построен. Новый ключ
    // читается из записи под своп-локом (SwapKey); старый — из KeyById прежнего снимка
    // (см. TaskIndexSnapshot). Пара (старый, новый) и есть весь дифф своп.
    // internal: тип полей internal-снимка TaskIndexSnapshot.
    internal sealed record TaskIndexKey(string? OwnerId, string? ProjectId, TaskItemStatus Status, DateTime? CompletedAt);

    private static TaskIndexKey KeyOf(TaskItem t) => new(t.OwnerId, t.ProjectId, t.Status, t.CompletedAt);

    /// <summary>
    /// Immutable снимок индекса. Опубликованный — не меняется никогда: мутация собирает
    /// из прежнего новый снимок и публикует его одним write (новая Revision). Читатель,
    /// взявший снимок, работает внутри него — ревизии не смешиваются.
    ///
    /// Порядок бакетов — по id (Ordinal); DoneByCompletedAt — по (CompletedAt, id), null
    /// первым: закрытая до появления CompletedAt старше любого окна (та же граница, что у
    /// IsHot). Запись с null OwnerId в индекс не входит: GetByOwner(null) её и раньше не
    /// отдавал (предикат t.OwnerId == userId на null ложен), personal-записи (ProjectId
    /// null) — не в ByProject (там их и не фильтровали).
    ///
    /// KeyById — ключ, под которым индекс ДЕРЖИТ запись. Он же источник правды для снятия
    /// старого ключа: при гонке двух мутаций одной задачи ключ, подсмотренный из объекта
    /// до своей правки, может оказаться уже чужим (первый мутатор его сдвинул), и снятие
    /// по нему оставило бы запись под вымышленным ключом. Индекс снимает тот ключ, который
    /// держит сам, — и в любом опубликованном снимке запись ровно в одном наборе бакетов.
    /// </summary>
    internal sealed class TaskIndexSnapshot
    {
        internal static readonly TaskIndexSnapshot Empty = new(
            0,
            new Dictionary<string, string[]>(StringComparer.Ordinal),
            new Dictionary<string, string[]>(StringComparer.Ordinal),
            new Dictionary<TaskItemStatus, string[]>(),
            [],
            new Dictionary<string, TaskIndexKey>(StringComparer.Ordinal));

        internal readonly long Revision;
        internal readonly Dictionary<string, string[]> ByOwner;
        internal readonly Dictionary<string, string[]> ByProject;
        internal readonly Dictionary<TaskItemStatus, string[]> ByStatus;
        internal readonly (DateTime? At, string Id)[] DoneByCompletedAt;
        internal readonly Dictionary<string, TaskIndexKey> KeyById;

        internal TaskIndexSnapshot(long revision,
            Dictionary<string, string[]> byOwner, Dictionary<string, string[]> byProject,
            Dictionary<TaskItemStatus, string[]> byStatus, (DateTime? At, string Id)[] doneByCompletedAt,
            Dictionary<string, TaskIndexKey> keyById)
        {
            Revision = revision;
            ByOwner = byOwner;
            ByProject = byProject;
            ByStatus = byStatus;
            DoneByCompletedAt = doneByCompletedAt;
            KeyById = keyById;
        }
    }

    // Порядок Done-списка: null CompletedAt первым (старше любого окна), затем по времени,
    // при равных — по id.
    private static int CompareDone((DateTime? At, string Id) x, (DateTime? At, string Id) y)
    {
        if (x.At != y.At)
        {
            if (x.At is null) return -1;
            if (y.At is null) return 1;
            return x.At.Value.CompareTo(y.At.Value);
        }
        return string.CompareOrdinal(x.Id, y.Id);
    }

    private static string[] BucketInsertId(string[] bucket, string id)
    {
        var i = Array.BinarySearch(bucket, id, StringComparer.Ordinal);
        if (i >= 0) return bucket; // уже в бакете — повторной вставки нет
        var at = ~i;
        var next = new string[bucket.Length + 1];
        Array.Copy(bucket, 0, next, 0, at);
        next[at] = id;
        Array.Copy(bucket, at, next, at + 1, bucket.Length - at);
        return next;
    }

    private static string[] BucketRemoveId(string[] bucket, string id)
    {
        var i = Array.BinarySearch(bucket, id, StringComparer.Ordinal);
        if (i < 0) return bucket; // его здесь нет — бакет не меняется
        if (bucket.Length == 1) return [];
        var next = new string[bucket.Length - 1];
        Array.Copy(bucket, 0, next, 0, i);
        Array.Copy(bucket, i + 1, next, i, bucket.Length - i - 1);
        return next;
    }

    // Ключ, которого нет в мапе и diff его не добавляет, — мапа не копируется:
    // не-ключевые поля (а таких правок большинство) не платят за копию индекса вовсе.
    // Null-ключи (отсутствующий OwnerId/ProjectId) отсекаются вызывающим: сюда приходит
    // только значимый ключ.
    private static Dictionary<TKey, string[]> MapWithId<TKey>(Dictionary<TKey, string[]> map, TKey key, string id)
        where TKey : notnull
    {
        var old = map.TryGetValue(key, out var b) ? b : [];
        var bucket = BucketInsertId(old, id);
        if (ReferenceEquals(bucket, old)) return map;
        // Копия сохраняет comparer источника (Ordinal для id-ключей) — поведение совпадения
        // ключей в новом снимке не должно отличаться от прежнего.
        var next = new Dictionary<TKey, string[]>(map, map.Comparer) { [key] = bucket };
        return next;
    }

    private static Dictionary<TKey, string[]> MapWithoutId<TKey>(Dictionary<TKey, string[]> map, TKey key, string id)
        where TKey : notnull
    {
        if (!map.TryGetValue(key, out var b)) return map;
        var bucket = BucketRemoveId(b, id);
        if (ReferenceEquals(bucket, b)) return map;
        var next = new Dictionary<TKey, string[]>(map, map.Comparer);
        if (bucket.Length == 0) next.Remove(key);
        else next[key] = bucket;
        return next;
    }

    private static (DateTime?, string)[] DoneInsertId((DateTime?, string)[] done, DateTime? at, string id)
    {
        var entry = (at, id);
        var i = Array.BinarySearch(done, entry, Comparer<(DateTime?, string)>.Create(CompareDone));
        if (i >= 0) return done;
        var pos = ~i;
        var next = new (DateTime?, string)[done.Length + 1];
        Array.Copy(done, 0, next, 0, pos);
        next[pos] = entry;
        Array.Copy(done, pos, next, pos + 1, done.Length - pos);
        return next;
    }

    private static (DateTime?, string)[] DoneRemoveId((DateTime?, string)[] done, DateTime? at, string id)
    {
        var i = Array.BinarySearch(done, (at, id), Comparer<(DateTime?, string)>.Create(CompareDone));
        if (i < 0) return done;
        var next = new (DateTime?, string)[done.Length - 1];
        Array.Copy(done, 0, next, 0, i);
        Array.Copy(done, i + 1, next, i, done.Length - i - 1);
        return next;
    }

    /// <summary>
    /// Новый снимок из прежнего: СТАРЫЙ ключ берётся из KeyById прежнего снимка — индекс
    /// снимает ровно то, что держит сам, — и в том же свопе ставится новый (null — запись
    /// удалена). Запись никогда не остаётся под ключом, которого у неё уже нет, и никогда
    /// не теряется между двумя публикациями. Ключ не изменился — прежний снимок
    /// (ReferenceEquals), своп не нужен. Метод полный: он или возвращает готовый снимок,
    /// или бросает до публикации — частичного индекса наружу нет.
    /// </summary>
    private static TaskIndexSnapshot BuildNext(TaskIndexSnapshot prev, string id, TaskIndexKey? newKey)
    {
        var oldKey = prev.KeyById.TryGetValue(id, out var held) ? held : null;
        if (oldKey == newKey) return prev;

        var byOwner = prev.ByOwner;
        var byProject = prev.ByProject;
        var byStatus = prev.ByStatus;
        var done = prev.DoneByCompletedAt;
        var keyById = prev.KeyById;

        if (oldKey is { } old)
        {
            if (old.OwnerId is { } oo) byOwner = MapWithoutId(byOwner, oo, id);
            if (old.ProjectId is { } op) byProject = MapWithoutId(byProject, op, id);
            byStatus = MapWithoutId(byStatus, old.Status, id);
            if (old.Status == TaskItemStatus.Done) done = DoneRemoveId(done, old.CompletedAt, id);
            keyById = new Dictionary<string, TaskIndexKey>(prev.KeyById, prev.KeyById.Comparer);
            keyById.Remove(id);
        }
        if (newKey is { } neu)
        {
            if (neu.OwnerId is { } no) byOwner = MapWithId(byOwner, no, id);
            if (neu.ProjectId is { } np) byProject = MapWithId(byProject, np, id);
            byStatus = MapWithId(byStatus, neu.Status, id);
            if (neu.Status == TaskItemStatus.Done) done = DoneInsertId(done, neu.CompletedAt, id);
            keyById = new Dictionary<string, TaskIndexKey>(keyById, keyById.Comparer);
            keyById[id] = neu;
        }

        if (ReferenceEquals(byOwner, prev.ByOwner) && ReferenceEquals(byProject, prev.ByProject)
            && ReferenceEquals(byStatus, prev.ByStatus) && ReferenceEquals(done, prev.DoneByCompletedAt)
            && ReferenceEquals(keyById, prev.KeyById))
            return prev;
        return new TaskIndexSnapshot(prev.Revision + 1, byOwner, byProject, byStatus, done, keyById);
    }

    // Тестовый шов (образец — PlanReplaceInterleaveHook, :880): вызывается между мутацией
    // полей записи и входом в своп-лок — детерминированная точка гонки для тестов
    // Index_ConcurrentOwnerMoves_* (доработка T2 после возврата ревью 0689f432). В проде null.
    internal Action? IndexSwapInterleaveHook { get; set; }

    /// <summary>
    /// Единственный путь свопa мутации: под _indexLock снимает новый ключ ИЗ ЗАПИСИ, фиксирует
    /// старый ключ, который индекс держит сам (KeyById), и публикует целый снимок одним write.
    /// Ключ не вычисляется до входа в лок: при гонке мутаций одной задачи порядок записи
    /// полей и порядок публикаций не совпадают — наружу мог бы лечь ключ ранней мутации при
    /// поздних полях записи (возврат ревью 0689f432: ByOwner держал u3 при OwnerId=u2,
    /// GetByOwner отдавал чужую задачу). Каждый своп берёт состояние записи на своём входе,
    /// а каждая смена ключа заканчивается своим входом в этот лок — последний своп видит все
    /// предшествующие записи полей (happens-before через лок), поэтому после успокоения
    /// индекс равен записям. Бросил BuildNext — ничего не опубликовано.
    /// Атомарность — у свопa, не у мутации объекта: между чужой правкой поля и своим входом
    /// в лок запись может измениться ещё раз — этот своп отдаст её в следующий снимок,
    /// а свой ключ поставит тот, кто писал последним (Test Index_ConcurrentMutationsAndReads).
    /// Равенство индекса записям — для записей, которые ещё в словаре: своп убранной записи
    /// гасится проверкой идентичности ниже (доработка X-1) — удалённая запись не может
    /// остаться в индексе ни при каком interleaving.
    /// </summary>
    private void SwapKey(TaskItem task)
    {
        IndexSwapInterleaveHook?.Invoke();
        lock (_indexLock)
        {
            // Гаситель призраков (доработка X-1, возврат ревью 8f163365): запись, убранная из
            // словаря, не ставит своей ключ. Конкурентный Update застал запись до удаления и
            // доходит до свопa после TryRemove — без этой проверки BuildNext увидел бы отсутствие
            // ключа (oldKey == null) и поставил его заново для уже несуществующей записи:
            // постоянный id-призрак в индексе и вечное предупреждение ResolveIds. Проверка по
            // идентичности, не по наличию: пересозданный тот же id (Create → InsertIndexed)
            // держит свой ключ и свой экземпляр записи, а этот своп принадлежит старому.
            if (!ReferenceEquals(_tasks.GetValueOrDefault(task.Id), task)) return;
            var prev = Volatile.Read(ref _index);
            var next = BuildNext(prev, task.Id, KeyOf(task));
            if (!ReferenceEquals(next, prev)) Volatile.Write(ref _index, next);
        }
    }

    /// <summary>
    /// Снятие записи из индекса (Delete / DeleteByProject): ключ берёт сам индекс (KeyById),
    /// запись не читается — её уже нет в словаре. Вызывается только внутри атома удаления
    /// под _indexLock, вместе с TryRemove (доработка X-1).
    /// </summary>
    private void DropKey(string id)
    {
        lock (_indexLock)
        {
            var prev = Volatile.Read(ref _index);
            var next = BuildNext(prev, id, null);
            if (!ReferenceEquals(next, prev)) Volatile.Write(ref _index, next);
        }
    }

    // Мутация, способная менять ключ: меняет запись телом, затем своп снимает новый ключ
    // из записи под своим локом. Ключ не изменился — BuildNext возвращает прежний снимок,
    // публикации нет (таких правок большинство).
    private void MutateKey(TaskItem task, Action mutate)
    {
        mutate();
        SwapKey(task);
    }

    // Вставка новой записи: словарь и индекс — под одним _indexLock, читатель никогда не
    // видит запись в корпусе, но отсутствующую в индексе (снятие — тем же атомом в Delete).
    private void InsertIndexed(TaskItem task)
    {
        lock (_indexLock)
        {
            _tasks[task.Id] = task;
            var prev = Volatile.Read(ref _index);
            Volatile.Write(ref _index, BuildNext(prev, task.Id, KeyOf(task)));
        }
    }

    // Полный индекс из текущего словаря — один проход. Нужен только Load'у после union
    // hot/cold; дальше индекс ведётся точечными мутациями.
    private TaskIndexSnapshot BuildFullIndex(long revision)
    {
        var byOwner = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        var byProject = new Dictionary<string, List<string>>(StringComparer.Ordinal);
        var byStatus = new Dictionary<TaskItemStatus, List<string>>();
        var done = new List<(DateTime? At, string Id)>();
        var keyById = new Dictionary<string, TaskIndexKey>(StringComparer.Ordinal);
        foreach (var t in _tasks.Values)
        {
            if (t.OwnerId is { } o) AddToBucket(byOwner, o, t.Id);
            if (t.ProjectId is { } p) AddToBucket(byProject, p, t.Id);
            AddToBucket(byStatus, t.Status, t.Id);
            if (t.Status == TaskItemStatus.Done) done.Add((t.CompletedAt, t.Id));
            keyById[t.Id] = KeyOf(t);
        }
        return new TaskIndexSnapshot(revision,
            Freeze(byOwner, StringComparer.Ordinal), Freeze(byProject, StringComparer.Ordinal),
            Freeze(byStatus, null), FreezeDone(done), keyById);
    }

    private static void AddToBucket<TKey>(Dictionary<TKey, List<string>> map, TKey key, string id) where TKey : notnull
    {
        if (!map.TryGetValue(key, out var list)) map[key] = list = [];
        list.Add(id);
    }

    private static Dictionary<TKey, string[]> Freeze<TKey>(Dictionary<TKey, List<string>> map, IEqualityComparer<TKey>? comparer) where TKey : notnull
    {
        var frozen = new Dictionary<TKey, string[]>(map.Count, comparer);
        foreach (var (key, list) in map)
        {
            list.Sort((a, b) => string.CompareOrdinal(a, b));
            frozen[key] = list.ToArray();
        }
        return frozen;
    }

    private static (DateTime?, string)[] FreezeDone(List<(DateTime?, string)> done)
    {
        done.Sort(CompareDone);
        return done.ToArray();
    }

    // Записи владельца / проекта из индекса — тот же набор, что линейный фильтр по
    // _tasks.Values, но без скана чужих записей. Сортировку и прочие предикаты делает
    // вызывающий — как делал раньше.
    private List<TaskItem> OwnerTasks(string? ownerId) =>
        ownerId is { } o && Volatile.Read(ref _index).ByOwner.TryGetValue(o, out var bucket)
            ? ResolveIds(bucket) : [];

    private List<TaskItem> ProjectTasks(string projectId) =>
        Volatile.Read(ref _index).ByProject.TryGetValue(projectId, out var bucket) ? ResolveIds(bucket) : [];

    // id из индекса → записи. Отсутствующий id — сигнал рассогласования индекса с словарём
    // (штатно невозможен: индекс ведётся теми же мутациями, что и словарь) — логируем,
    // молча не пропускаем (тот же порядок, что у BuildByIds).
    private List<TaskItem> ResolveIds(string[] ids)
    {
        var list = new List<TaskItem>(ids.Length);
        foreach (var id in ids)
        {
            if (_tasks.TryGetValue(id, out var t)) list.Add(t);
            else _log?.LogWarning("TaskManager: id {TaskId} в индексе, но не в словаре — выборка его не отдаст", id);
        }
        return list;
    }

    // Тестовый шов (T2): текущий опубликованный снимок — для дифференциальной проверки
    // индекса и теста гонки. В проде не читается.
    internal TaskIndexSnapshot CurrentIndexSnapshot => Volatile.Read(ref _index);

    // Пометить стор изменённым. Файл пишется не сразу: изменения копятся, а запись
    // случается не чаще раза в _saveDebounce (см. DefaultSaveDebounce). Пачка правок
    // одной задачи подряд схлопывается в одну пересериализацию файла целиком.
    // При _saveDebounce <= 0 (Tasks:SaveDebounceMs=0) пишем синхронно, как раньше.
    private void ScheduleSave()
    {
        // Содержимое стора изменилось (или позвал no-op — допустимо): ревизия вверх (D2).
        // До early-return про взведённый таймер: правка, уехавшая в тот же сброс, — тоже правка.
        Interlocked.Increment(ref _contentRevision);
        bool writeNow;
        lock (_dirtyLock)
        {
            _dirty = true;
            // После Dispose таймера, который донесёт правку до диска, уже нет — пишем сами.
            writeNow = _saveTimer is null || _disposed;
            if (!writeNow)
            {
                // Таймер уже взведён — эта правка уедет в тот же сброс. Перевзводить нельзя:
                // непрерывный поток правок откладывал бы запись бесконечно.
                if (_timerArmed) return;
                _timerArmed = true;
                _saveTimer!.Change(_saveDebounce, Timeout.InfiniteTimeSpan);
            }
        }
        if (writeNow) Flush();
    }

    private void OnSaveTimer()
    {
        lock (_dirtyLock) _timerArmed = false;
        // Исключение из колбэка таймера некому поймать — оно уронит процесс. Стор не
        // настолько важен: логируем и ждём следующей правки (она взведёт таймер заново).
        try { Flush(); }
        catch (Exception ex) { Console.Error.WriteLine($"[TaskManager] не удалось сохранить {_storePath}: {ex.Message}"); }
    }

    // Разделение по частям стора. Горячая: всё не-Done + Done с CompletedAt младше окна.
    // Холодная: остальные Done, включая CompletedAt == null — задача, закрытая до появления
    // CompletedAt, старше любого окна, и держать её в hot значило бы гадать.
    // Граница half-open [0, окно): ровно окно — уже cold.
    private bool IsHot(TaskItem t, DateTime nowUtc) =>
        t.Status != TaskItemStatus.Done
        || (t.CompletedAt is { } at && nowUtc - at < _hotWindow);

    // Фазы записи стора — имена для тестовой fault-инъекции (TaskManagerHotColdTests).
    internal enum StorePhase { ColdInsurance, Hot, ColdFinal }

    // Fault-инъекция для тестов: вызывается перед каждой записью файла; тест бросает на
    // выбранной фазе — flush останавливается на границе фазы, и на диске остаётся ровно то,
    // что было записано до неё. В проде всегда null.
    internal Action<StorePhase, string>? WriteFaultForTest;

    // Вызывать только под _saveLock.
    private void WriteStore(StorePhase phase, string path, List<TaskItem> items)
    {
        WriteFaultForTest?.Invoke(phase, path);
        JsonFileStore.Save(path, items, SaveOptions);
    }

    // Собрать записи по id учёта. Все id множества по инварианту «после успешного flush
    // учёт = id стора» живые; отсутствующую запись не молча пропускаем, а логируем:
    // это сигнал рассогласования учёта, а не штатный путь.
    private List<TaskItem> BuildByIds(HashSet<string> ids)
    {
        var list = new List<TaskItem>(ids.Count);
        foreach (var id in ids)
        {
            if (_tasks.TryGetValue(id, out var t)) list.Add(t);
            else _log?.LogWarning("TaskManager: id {TaskId} в учёте стора, но не в словаре — запись не будет сохранена", id);
        }
        return list;
    }

    /// <summary>
    /// Записать накопленные изменения немедленно. Идемпотентна: без несохранённых
    /// изменений ничего не делает. Нужна там, где состояние на диске обязано быть
    /// актуальным прямо сейчас: при штатном завершении (<see cref="Dispose"/> и хук
    /// остановки хоста) и в тестах, которые читают файл сразу после операции.
    ///
    /// Три фазы под одним _saveLock (T1, hot/cold): 1) страховочный cold — всё, что было
    /// на диске и уже не в hot, кроме удалённых; 2) новый hot; 3) окончательный cold.
    /// Порядок фаз и есть гарантия: то, что уходит из hot, лежит на диске до перезаписи
    /// hot; то, что возвращается в hot, снимается с диска в фазе 3.
    ///
    /// Dirty-флаг гасится ДО снятия снимка, а не в конце флэша (доработка T1, ревью
    /// 60f9be01): правка, приехавшая в это окно, поднимает флаг заново — в худшем
    /// случае она получит лишнюю запись следом, но не потеряется. Сбой любой фазы
    /// поднимает флаг обратно и оставляет _deletedIds — следующий flush повторит
    /// запись, а диск держит прежнее состояние или безопасный дубль (id в двух
    /// файлах при загрузке разрешается hot-wins).
    /// </summary>
    public void Flush()
    {
        lock (_saveLock)
        {
            lock (_dirtyLock)
            {
                if (!_dirty) return;
                // Сброс до снимка: правка, приехавшая во время записи, поднимет флаг
                // заново и доедет до диска следующим флэшем — правка после снимка не теряется.
                _dirty = false;
            }

            try
            {
                var nowUtc = DateTime.UtcNow;
                // Снимок под _saveLock, который порядковывает только флэши между собой: мутаторы
                // живут вне этого лока, поэтому в снимок может попасть полупомутанная запись
                // (Status=Done без CompletedAt — тело MutateKey не атомарно). Принятая
                // ограничительная оговорка (хвост ревью X-1.6): такая запись при загрузке
                // считается старшей cold, а мутация сама поднимает dirty — следующий флэш
                // дописывает целое состояние (самоисправление зафиксировано тестом
                // ПолупомутаннаяЗапись_ДоезжаетЦелойДоДиска в TaskManagerHotColdTests).
                var hot = new List<TaskItem>();
                var cold = new List<TaskItem>();
                foreach (var t in _tasks.Values)
                    (IsHot(t, nowUtc) ? hot : cold).Add(t);
                var hotIds = new HashSet<string>(hot.Select(t => t.Id), StringComparer.Ordinal);
                var coldIds = new HashSet<string>(cold.Select(t => t.Id), StringComparer.Ordinal);

                // Фаза 1 — страховочный cold: (oldCold ∪ newCold ∪ (oldHot − newHot)) − deletedIds.
                // id из oldCold, ставшие hot (переоткрытые), входят намеренно: их новая запись
                // уедет только во фазе 2, а старый hot их не держал — без них обрыв между
                // фазами потерял бы их вовсе. Дубль «в двух файлах» безопасен: при загрузке
                // он разрешается hot-wins, а фазой 3 снимается с диска.
                var safeColdIds = new HashSet<string>(_writtenColdIds, StringComparer.Ordinal);
                safeColdIds.UnionWith(coldIds);
                foreach (var id in _writtenHotIds)
                    if (!hotIds.Contains(id)) safeColdIds.Add(id);
                safeColdIds.ExceptWith(_deletedIds);

                // Cold дописываем только когда он действительно меняется: неизменный архив
                // не трогаем — в этом весь смысл разделения, обычный flush не пересериализует
                // его заново.
                if (!safeColdIds.SetEquals(_writtenColdIds))
                {
                    var safeCold = BuildByIds(safeColdIds);
                    WriteStore(StorePhase.ColdInsurance, _coldStorePath, safeCold);
                    _writtenColdIds.Clear();
                    foreach (var t in safeCold) _writtenColdIds.Add(t.Id);
                    _coldWrittenAtUtc = nowUtc;
                }

                // Фаза 2 — новый hot. Пишется при любой грязной записи: горячая часть — рабочий
                // файл, его содержимое меняется чаще всего; цена снижена ровно тем, что cold
                // здесь не пересериализуется.
                WriteStore(StorePhase.Hot, _storePath, hot);
                _writtenHotIds.Clear();
                foreach (var id in hotIds) _writtenHotIds.Add(id);

                // Фаза 3 — окончательный cold: истинный архив без «страховых» копий
                // переоткрытых и со свежим содержимым, если оно менялось (по UpdatedAt записей
                // против момента последней записи — см. учёт выше).
                if (!coldIds.SetEquals(_writtenColdIds)
                    || _coldContentDirty
                    || cold.Any(t => t.UpdatedAt > _coldWrittenAtUtc))
                {
                    WriteStore(StorePhase.ColdFinal, _coldStorePath, cold);
                    _writtenColdIds.Clear();
                    foreach (var id in coldIds) _writtenColdIds.Add(id);
                    _coldWrittenAtUtc = nowUtc;
                    _coldContentDirty = false;
                }
            }
            catch
            {
                // Признак сбоя, а не флаг сброса: поднимаем dirty обратно и оставляем
                // _deletedIds — следующий flush повторит запись.
                lock (_dirtyLock) _dirty = true;
                throw;
            }

            // Удалённые id: они добавляются только под _saveLock (Delete, DeleteByProject) —
            // ни одно удаление не могло просочиться в это окно; к этой точке все учтённые
            // id уже обработаны фазами.
            _deletedIds.Clear();
        }
    }

    // Гасим таймер и досбрасываем несохранённое. Зовётся контейнером DI при остановке
    // хоста; двойной вызов безопасен (форвардер ITaskStatusReader зарегистрирован
    // фабрикой, и контейнер отслеживает тот же экземпляр вторично).
    public void Dispose()
    {
        lock (_dirtyLock)
        {
            if (_disposed) return;
            _disposed = true;
        }
        _saveTimer?.Dispose();
        // Последняя попытка записи при остановке: сбой оставленный dirty (T1) даёт ей
        // шанс дописаться, но второй попытки уже нет — падение не должно ронять остановку
        // хоста (тот же смысл, что у гашения в колбэке таймера).
        try { Flush(); }
        catch (Exception ex) { _log?.LogWarning("TaskManager: финальный flush при остановке не удался: {Error}", ex.Message); }
        GC.SuppressFinalize(this);
    }

    // Дописывание позднего доклада исполнителя к пометке снятия человеком (волна 1
    // team-blocker-honest, дефект f3965801): после снятия Status/Outcome заблокированы,
    // но ResultMarkdown остался открытым — гонка неустранима, и без доклада исполнителя
    // его работа пропадёт. Поэтому доклад дописывается отдельным разделом к существующему
    // тексту штаба (или подменяет его, если штаб ещё ничего не записал). Помечаем
    // раздел явно — иначе теряется граница между «снято человеком» и «итог хода».
    private static string? AppendExecutorNote(string? existing, string? incoming)
    {
        if (string.IsNullOrWhiteSpace(incoming)) return existing;
        if (string.IsNullOrWhiteSpace(existing)) return incoming;
        return existing + "\n\n— Доклад исполнителя после снятия —\n" + incoming;
    }

    // Дописывание повторного доклада к итогу закрытой карточки (расследование 88444536, п.2):
    // второй tasks_complete не затирает первый ResultMarkdown, а добавляет его к нему. Дата в
    // заголовке обязательна — иначе теряется граница между итогами разных циклов исполнения.
    // Дата — UTC (минор 3 ревью b6c2bca9): карточка хранится в UTC, заголовок — та же шкала,
    // дата в тексте не зависит от часовой зоны сервера. Поведение не меняется — фиксация в комментарии.
    // Идемпотентность (минор 2 того же ревью): ретрай того же tasks_complete (исполнитель повторил
    // тот же доклад после сбоя доставки) не должен плодить второй такой же блок: последний блок уже
    // равен этому тексту — текст возвращается без изменений.
    private static string AppendCompletionSupplement(string? existing, string incoming)
    {
        if (string.IsNullOrWhiteSpace(existing)) return incoming;
        const string marker = "— Дополнение (";
        var last = existing.LastIndexOf(marker, StringComparison.Ordinal);
        if (last >= 0)
        {
            var headerEnd = existing.IndexOf(") —\n", last, StringComparison.Ordinal);
            if (headerEnd >= 0 && string.Equals(
                existing[(headerEnd + 4)..].Trim(), incoming.Trim(), StringComparison.Ordinal))
                return existing;
        }
        return existing + $"\n\n— Дополнение ({DateTime.UtcNow:yyyy-MM-dd}) —\n" + incoming;
    }
}

public record CreateTaskRequest(
    string Title,
    // Клиентский id для офлайн-создания (идемпотентный replay). null/пусто → сервер генерит Guid.
    string? Id = null,
    string? Description = null,
    TaskItemStatus? Status = null,
    string? ColumnId = null,
    TaskItemPriority? Priority = null,
    string? DueDate = null,
    string? DueTime = null,
    int? ReminderMinutes = null,
    TaskItemAssignee? Assignee = null,
    TaskRecurrence? Recurrence = null,
    string? LinkedSessionId = null,
    // Исполнение от лица персоны (assignee=Claude); null/пусто — обычный Claude
    string? PersonaId = null,
    // Markdown-итог выполнения (null = не менять, "" = очистить)
    string? ResultMarkdown = null,
    List<string>? LinkedFiles = null,
    List<CreateSubtaskRequest>? Subtasks = null,
    List<string>? Labels = null,
    string? SourceNoteId = null,
    int? SourceNoteLine = null,
    // Время жизни чата исполнения (мин); не передано — дефолт 1440 (сутки),
    // отрицательное — бессрочно, N>=0 — TTL. Имеет смысл только при исполнителе Claude.
    int? ExecutionExpiresAfterMinutes = null,
    // Уровень модели исполнителя: "strong|medium|weak"; не передано/пусто — не задан
    string? ModelTier = null,
    // Происхождение: персона-постановщик и чат-источник (проставляет tasks-server из env
    // хода; UI/API их не шлют — null). См. TaskItem.CreatedByPersonaId/SourceSessionId.
    string? CreatedByPersonaId = null,
    string? SourceSessionId = null,
    // Явный признак происхождения (S2b-1, доработка): запись создана человеком. Проставляет
    // вызывающий: только человеческие пути (UI/API в TasksController под пользовательским
    // токеном; тот же REST-эндпоинт под сервисным токеном — агентский путь, признак ставится
    // по типу токена, FS-XT3). Дефолт false — CreatedByUserId=null (fail-closed): merge-задача,
    // сборка архитектора, тулсет задач и волна автора не получают; происхождение не выводится
    // из отсутствия маркеров выше. См. TaskItem.CreatedByUserId.
    bool CreatedByHuman = false,
    // Актор-создатель, подставленный СЕРВЕРОМ (F-9): актор хода-создателя в MCP (GetTurnActor),
    // автор чата-штаба у волны, вызывающий человек у сборки архитектора/мержа. Автозапуск
    // исполнителя наследует именно его (TaskLaunchActor). Из тела REST не принимается: его
    // ставит сам контроллер — для личной задачи зануляет (создающий и есть владелец записи),
    // для задачи общего проекта называет id вызывающего-участника: автор там не совпадает с
    // ключом записи (F2-T1, см. CreatedByUserId выше). Фон/система без актора — null.
    string? CreatedByActorUserId = null,
    // Дерево для чата-исполнителя (см. TaskItem.WorktreePath): путь СУЩЕСТВУЮЩЕГО worktree
    // проекта и его ветка. У личной задачи игнорируются.
    string? WorktreePath = null,
    string? WorktreeBranch = null,
    // Вид карточки: обычная задача или дефект (правила DefectRules); не передано — Task.
    TaskKind? Kind = null,
    // Шаги воспроизведения дефекта (DefectRules.EnsureReproOnReview требует Repro.Steps
    // при попадании в review-колонку); у обычной задачи игнорируется.
    DefectRepro? Repro = null,
    // Адресат доклада от родительской задачи (см. TaskItem.ReportToSessionId); UI/REST не шлют
    string? ReportToSessionId = null,
    // ─── Фича (режим «Исполнение фичи») ───
    // Id задачи-эпика фичи; null — задача вне фичи. Валидация: эпик существует,
    // тот же OwnerId и Role=feature (TaskManager.ValidateFeatureFields).
    string? FeatureId = null,
    // Роль задачи в фиче (TaskRoles): feature · cut · plan · step · rework · review · qa · final · merge · consult
    string? Role = null,
    // Код шага из плана («B1", «F2"); у step/rework, по нему доработка склеивается со своим шагом
    string? StepRef = null,
    // Линия («бэк", «фронт"); у step/rework, подпись берётся как есть
    string? Lane = null,
    // Id задач, которые оценивает это ревью/проверка/финал; null — не задано
    List<string>? ReviewOf = null,
    // Структурный список шагов плана (только у role=plan); null — не задано
    List<PlannedStep>? PlanSteps = null,
    // «Ждёт вас»: REST-тело поле не принимает (продюсер — только MCP tasks_update → SetAwaitingHuman)
    [property: JsonIgnore] DateTime? AwaitingHumanSince = null,
    [property: JsonIgnore] string? AwaitingHumanReason = null,
    // Вердикт (TaskVerification.Verdict): accepted · accepted_with_remarks · returned · withdrawn;
    // null = старая семантика «проверено»
    TaskVerification? Verification = null,
    // Критерии приёмки (измеримые); пустой Id получает «cN». См. AcceptanceRules
    List<AcceptanceCriterion>? Acceptance = null,
    // Этап маршрута эпика (WorkflowGraph.StageFor, G2): нужен, когда роль/линия не выбирают этап
    // однозначно (параллельный маршрут). Только при создании: в Update слепок неизменен.
    string? StageId = null);

public record CreateSubtaskRequest(string Title);

public record UpdateTaskRequest(
    string? Title = null,
    string? Description = null,
    TaskItemStatus? Status = null,
    TaskItemPriority? Priority = null,
    string? DueDate = null,
    string? DueTime = null,
    // null = не менять, отрицательное = убрать напоминание
    int? ReminderMinutes = null,
    TaskItemAssignee? Assignee = null,
    // Человек-исполнитель (S2b-2a): id участника проекта задачи. null = не менять,
    // "" = снять (обратно к владельцу). id самого владельца — то же, что снять: «Me» без поля
    // читается как владелец (ResolveMeUserId), отдельного значения «на себя» в записи нет.
    // Членство и роль проверяет дверь (TaskManager проекта не видит): не участник → 400
    // assignee_not_member, читатель → 400 reader_not_assignable, личная задача для чужого id
    // — тот же отказ. Задача с персоной-исполнителем — отказ в TaskManager
    // (person_task_not_assignable): инвариант «персона ⇒ Claude» не ломается.
    string? AssigneeUserId = null,
    // null = не менять, Type=None = убрать повторение
    TaskRecurrence? Recurrence = null,
    string? LinkedSessionId = null,
    // Персона-исполнитель: null = не менять, "" = убрать
    string? PersonaId = null,
    // Markdown-итог выполнения: null = не менять, "" = очистить
    string? ResultMarkdown = null,
    List<string>? LinkedFiles = null,
    List<UpdateSubtaskRequest>? Subtasks = null,
    List<string>? Labels = null,
    // Порядок карточки на доске (drag внутри/между колонок); null = не менять
    double? Order = null,
    // Колонка доски проекта; null = не менять, "" = сброс на дефолт категории
    string? ColumnId = null,
    // Смена проекта: null = не менять, "" = сделать личной (ProjectId=null), guid = привязать
    string? ProjectId = null,
    // Время жизни чата исполнения: null = не менять, отрицательное = бессрочно, N>=0 = TTL
    int? ExecutionExpiresAfterMinutes = null,
    // Уровень модели исполнителя: null = не менять, "" = сбросить, "strong|medium|weak" = задать
    string? ModelTier = null,
    // Дерево чата-исполнителя (см. TaskItem.WorktreePath): null = не менять, "" = сбросить
    string? WorktreePath = null,
    string? WorktreeBranch = null,
    // Вид карточки: null = не менять, значение = сменить (dефект ⇄ задача)
    TaskKind? Kind = null,
    // Шаги воспроизведения дефекта: null = не менять, объект = задать целиком
    // (частичного обновления нет — как у Labels/Subtasks)
    DefectRepro? Repro = null,
    // Вердикт проверки: null = не менять. Клиент шлёт только Notes — VerifiedAt/PersonaId
    // подставляет контроллер из сессии вызова (X-Caller-Session-Id) перед вызовом TaskManager
    TaskVerification? Verification = null,
    // Исход дефекта: null = не менять. Единственное значение этой волны — ClosedWithoutCheck
    // (внутренние пути закрытия без отдельной проверки)
    DefectOutcome? Outcome = null,
    // Запустивший исполнителя (адресат доклада): null = не менять, "" = сбросить
    string? ExecutorLaunchedBySessionId = null,
    string? ExecutorLaunchedByPersonaId = null,
    // ─── Фича (режим «Исполнение фичи») ─── null = не менять, "" = сбросить (строки)
    // Id задачи-эпика фичи; валидация — как в Create (TaskManager.ValidateFeatureFields)
    string? FeatureId = null,
    // Роль задачи в фиче (TaskRoles); null = не менять, "" = сбросить
    string? Role = null,
    // Код шага из плана; null = не менять, "" = сбросить
    string? StepRef = null,
    // Линия; null = не менять, "" = сбросить
    string? Lane = null,
    // Id задач, которые оценивает это ревью/проверка/финал; null = не менять, список = задать целиком
    List<string>? ReviewOf = null,
    // Структурный список шагов плана (только у role=plan); null = не менять, список = задать целиком
    List<PlannedStep>? PlanSteps = null,
    // «Ждёт вас»: REST-тело поле не принимает (см. CreateTaskRequest); null = не менять
    [property: JsonIgnore] DateTime? AwaitingHumanSince = null,
    [property: JsonIgnore] string? AwaitingHumanReason = null,
    // Критерии приёмки: null = не менять, список = задать целиком (пустой — снять все).
    // Исполнитель-чат своей задачи критерии не меняет (TaskManager.Update, callerIsExecutor)
    List<AcceptanceCriterion>? Acceptance = null,
    // Свидетельства: null = не менять, список = добавить/заменить по criterionId
    List<AcceptanceEvidence>? Evidence = null);

public record UpdateSubtaskRequest(string Id, string Title, bool IsDone);

/// <summary>Итог снятия закрытого хвоста при мерже (TaskManager.WithdrawMergeTail, FS-XT1):
/// Withdrawn — фактически снятые задачи (по ним вещается task_changed); NotAppliedKeys — ключи
/// шагов из заявленных, которые к моменту применения перестали быть закрытым хвостом (у цепочки
/// появился живой виток или вердикт). «Не применено» — ответ вызывающему (он решает заново по
/// свежему состоянию), а не сбой: состояние фичи изменилось между его снимком и замком стора.</summary>
public sealed record MergeTailResult(IReadOnlyList<TaskItem> Withdrawn, IReadOnlyList<string> NotAppliedKeys);

// Коды отказа операций смены маршрута (M2, разрез 6fa30f10 §3): вызывающий слой маппит их в
// HTTP/MCP-ответ (route_changed/mandate_invalid → 409, rules_denied/not_found → 400/404).
// Исключений наружу нет — только результат-отказ.
public static class WorkflowChangeCodes
{
    public const string RouteChanged = "route_changed";
    public const string MandateInvalid = "mandate_invalid";
    public const string RulesDenied = "rules_denied";
    public const string RouteNotConfirmed = "route_not_confirmed";
    public const string FeatureClosed = "feature_closed";
    public const string NotPending = "not_pending";
    public const string NotLastChange = "not_last_change";
    public const string InvalidTarget = "invalid_target";
    public const string NotFound = "not_found";
    public const string BadSource = "bad_source";
}

// Контекст смены маршрута для ConfirmCore (разрез §3 «Атомарность»): ExpectedFingerprint —
// отпечаток маршрута, под который готовилась смена (CAS внутри замка); MandateId — мандат,
// по которому применяется цель; RequestId — заявка, которую одобряют; Actor/Session/Persona/
// Reason — атрибуция журнальной записи; Kind — change | rollback.
public sealed record WorkflowChangeContext
{
    public required string ExpectedFingerprint { get; init; }
    public string? MandateId { get; init; }
    public string? RequestId { get; init; }
    public string? ActorUserId { get; init; }
    public string? SessionId { get; init; }
    public string? PersonaId { get; init; }
    public string? Reason { get; init; }
    public string Kind { get; init; } = FeatureWorkflowChangeKinds.Change;
    // Делегированный ход (признак DelegatedTurnGate): исполнитель шага ничего не применяет.
    public bool Delegated { get; init; }
}

// Результат операций смены маршрута: Applied + код отказа (WorkflowChangeCodes) с текстом.
// Epic заполнен даже при отказе (состояние не изменилось) — вызывающему удобно читать журнал.
public sealed record WorkflowChangeResult
{
    public bool Applied { get; init; }
    public string? Code { get; init; }
    public string? Error { get; init; }
    public string? ChangeId { get; init; }
    public bool AlreadyConfirmed { get; init; }
    public TaskItem? Epic { get; init; }
}
