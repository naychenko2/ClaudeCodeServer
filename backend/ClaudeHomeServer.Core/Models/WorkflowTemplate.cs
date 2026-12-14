using ClaudeHomeServer.Services; // ModelTier — примитив спины (по образцу Persona.cs)

namespace ClaudeHomeServer.Models;

// Модели шаблона процесса фичи (разрез docs/research/ai-fabrika-workflow-cut-2026-11.md §1 —
// поля дословно оттуда). Строки, а не enum (тот же урок, что у TaskRoles): откат кода ломает
// чтение enum'а, а незнакомые строки старый код при чтении просто игнорирует.
// Правила и клампы — не здесь: WorkflowRules (вертикаль Tasks).

// Присутствие этапа в маршруте (разрез §1 «Пропуск»): пропуск выражен полем, а не отсутствием
// этапа — состав маршрута остаётся видимым в шаблоне.
// on — этап в маршруте всегда; optional — по умолчанию в маршруте, человек или рекомендатель
// может снять; off — этапа в этом шаблоне нет (фаст-трек: design=off, qa=off).
public static class WorkflowStagePresence
{
    public const string On = "on";
    public const string Optional = "optional";
    public const string Off = "off";

    public static readonly IReadOnlyList<string> All = [On, Optional, Off];
}

// Кто ведёт этап плана (разрез d605d245 §1.6, WorkflowStage.Executor): staff — штаб (план
// пишет координатор чата-штаба), task — обычная plan-задача. Строки, а не enum (урок
// WorkflowStagePresence). Белый список — WorkflowRules; дефолты разворачивает StageGates.
public static class WorkflowStageExecutors
{
    public const string Staff = "staff";
    public const string Task = "task";

    public static readonly IReadOnlyList<string> All = [Staff, Task];
}

// Политика простоя исполнителя этапа (разрез §1, §3 «ClassifyStall», инвариант И3):
// nudge-alert — как сейчас (толкач + уведомление); alert — без автохода;
// stop-alert — остановка исполнителя существующим путём «Стоп» плюс уведомление.
// Строки, а не enum (урок McpCatalogRef). Белый список — WorkflowRules.
public static class WorkflowStallPolicies
{
    public const string NudgeAlert = "nudge-alert";
    public const string Alert = "alert";
    public const string StopAlert = "stop-alert";

    public static readonly IReadOnlyList<string> All = [NudgeAlert, Alert, StopAlert];
}

// Ссылка на версию шаблона (BasedOn): у проектного шаблона — от какого глобального он форкнут.
public class WorkflowTemplateRef
{
    public string TemplateId { get; set; } = "";
    public int Version { get; set; }
}

// Этап шаблона = роль задачи из закрытого набора TaskRoles (разрез §0.3: новых видов работ
// шаблон не вводит; rework берёт этап step). Порядок этапов — порядок маршрута.
public class WorkflowStage
{
    // Ключ из TaskRoles: cut | design | plan | step | review | qa | final | merge.
    public string Role { get; set; } = "";
    // Id этапа (разрез 2 §1.1): slug [a-z0-9-]{1,32}, уникален в шаблоне; null → Role
    // (у линейных шаблонов id этапа равен роли). Роль может повторяться, id — нет.
    public string? Id { get; set; }
    // Имя этапа (G7, решение контракта a5d0c76e по возврату R-C3a): необязательное, 1..40
    // после обрезки по краям, пустая → null. Обязательно и различно в группе этапов с общей
    // парой (Role, Lane) — сторож один: WorkflowRules. В StageSnapshot не входит: показ идёт
    // через проекцию (FeatureStage.Title), исполнителю имя не нужно.
    public string? Title { get; set; }
    // Предшественники: id этапов, стоящих РАНЬШЕ в списке; null → [предыдущий в списке];
    // [] → корень. Порядок списка — топологический, поэтому цикл невозможен по построению.
    public List<string>? After { get; set; }
    // Линия работы, только у step: back | front | other (лексика FeatureProjector.NormalizeLane).
    public string? Lane { get; set; }
    public string Presence { get; set; } = WorkflowStagePresence.On;
    // ─── Интерактивные этапы (разрез d605d245 §2.1) ───
    // Показ результата этапа (ключевой чат, страница фичи). Допустимы только у ролей
    // interview|plan|design (WorkflowRules); у прочих — ошибка валидации. null — дефолт
    // резолвера StageGates (Show=true). Аддитивное nullable-поле: WhenWritingNull — формат
    // старых записей и бэкапа не меняется, BackupSchema.Version не растёт (образец —
    // ConfirmationSource ниже).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? Show { get; set; }
    // Требование согласования результата человеком (S-AP). Approval=true ⇒ Show=true
    // (валидация WorkflowRules). null — дефолт StageGates (Approval у plan штаб-фичи).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? Approval { get; set; }
    // Кто ведёт план: staff | task (WorkflowStageExecutors). Допустим только у ролей
    // interview|plan|design; null — дефолт StageGates (staff у штаб-фичи, task у прочих).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Executor { get; set; }
    // Явный признак этапа поиска (B1, ревью-пара «поиск → проверка»): этап сдаёт кандидатов
    // ревью, суждения о коде не выносит — закрывается без вердикта. Допустим только у review
    // (валидация WorkflowRules); замораживается в RouteStage при подтверждении и копируется в
    // StageSnapshot при создании задачи. Структурное правило «review → review» НЕ применяется:
    // оно ловит pilot-double-local-review (у проверяющего там настоящий вердикт) и перечитывает
    // старые accepted — запрещено брифом. Слепки без флага читаются как «не задано» (миграции
    // нет). Аддитивное nullable-поле: WhenWritingNull — формат старых записей и бэкапа не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? NoVerdict { get; set; }
    // Флаг требований фичи (шаг 2A фичи «требования фичи и сходимость»): true — результат
    // этапа (бриф интервью / нарезка) предлагает нумерованный список проверяемых требований
    // R1…Rn; false/нет — «по ситуации». НЕ подменяет Presence/Approval: это отдельный флаг
    // состава результата. Допустим только у ролей interview|cut (WorkflowRules.RequirementsRoles),
    // у прочих — ошибка валидации. Копируется в RouteStage (WorkflowGraph.Resolve) и в слепок
    // (TaskManager.BuildStageSnapshot) как заморозка: подтверждённый маршрут не читает свежую
    // настройку задним числом. Аддитивное nullable-поле: WhenWritingNull — формат старых
    // записей и бэкапа не меняется, BackupSchema.Version не растёт.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? RequireRequirements { get; set; }
    // Кого звать: подсказка оркестратору и предзаполнение personaId (разрез §3 TaskManager.Create).
    // Взаимоисключимо с PersonaId (валидирует WorkflowRules).
    public PersonaSpecialty? Specialty { get; set; }
    public string? PersonaId { get; set; }
    // Доп. текст этапа, только ДОБАВЛЯЕТСЯ к правилам хода (И6), никогда не вытесняет их.
    public string? Prompt { get; set; }
    // «Оркестратору после доклада» (фича 446f75cc, разрез f7f0b82b §1): текст этапа для
    // АДРЕСАТА реакции на доклад, хвостом существующей реакции (OrchestratorReportHint.Build).
    // Исполнитель его НЕ читает (И8, в отличие от Prompt). Уточняет проверки, но не определяет
    // доступы, следующий этап или исход задачи (И9). Рекомендуемые 300–500 знаков — подсказка
    // фронта; жёсткий лимит — WorkflowRules.OnReportPromptLimit. Не допустим у роли merge.
    // Нормализация (trim, пусто → null) — WorkflowTemplateStore.Normalize.
    // Аддитивное nullable-поле: WhenWritingNull — формат старых записей и бэкапа не меняется,
    // BackupSchema.Version не растёт (образец — Show выше).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? OnReportPrompt { get; set; }
    // Варианты текста реакции по исходам доклада (продолжение фичи 446f75cc, контракт v1 §1):
    // словарь «ключ исхода → текст» для ролей с исходами (step: done/rework_done; review,
    // qa, final: вердикты; поиск-ревью: search). Таблица ключей — WorkflowRules.ReportOutcomeKeys
    // (единый источник), проверка — WorkflowRules.Validate до записи; значение — не длиннее
    // OnReportPromptLimit после trim. Нормализация (trim значений, пустые записи убираются,
    // пустой объект → null) — WorkflowTemplateStore.Normalize; сохранение старым клиентом
    // (поле отсутствует — прежние варианты этапа, {} — явная очистка) — WorkflowTemplateStore.Save
    // (контракт v1 §4). Порядок ключей в JSON не значим: сравнение с пресетом — по отсортированным
    // ключам (WorkflowTemplateMeta.Canonical). В RouteStage не переносится; поле в StageSnapshot
    // и глубокая копия при создании задачи — контракт v1 §1, отдельный шаг (снимок и откат
    // маршрута). Аддитивное nullable-поле: WhenWritingNull — формат старых записей и бэкапа
    // не меняется, BackupSchema.Version не растёт.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<string, string>? OnReportPromptsByOutcome { get; set; }
    // Ячейки матрицы моделей в той же лексике ADR-007: id модели | "preset:{id}".
    // "tier:*" в ячейке запрещён (ячейка уже адресована уровнем) — та же проверка,
    // что у ячеек специальности (SpecialtySettingsStore.ValidateModelCell).
    public string? TierStrong { get; set; }
    public string? TierMedium { get; set; }
    public string? TierWeak { get; set; }
    // Ячейки усилия по уровням (та же шкала ModelCellRules.EffortScale, что у персоны и
    // специальности): этап закрепляет усилие ВЫБРАННОГО тира независимо от ячейки модели.
    // Пустая ячейка = «не задано» — усилие берётся как раньше (персона, специальность).
    // Проверка — WorkflowRules.Validate; нормализация — WorkflowTemplateStore.Normalize.
    // Аддитивные nullable-поля: WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortStrong { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortMedium { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortWeak { get; set; }
    // Уровень этапа: null — не задан (дальше персона → специальность → слоты).
    public ModelTier? DefaultTier { get; set; }
    // Только СУЖЕНИЕ прав поверх персоны (И5), никогда не расширение.
    public List<string>? DisallowedTools { get; set; }
    // Подмножество ключей MCP, уже выданных персоне; null — без сужения.
    public List<string>? McpAllow { get; set; }
    // Порог молчания [5..240] минут; null — Tasks:ExecutorStaleMinutes (дефолт конфига).
    // Обойти таймаут нельзя: NormalizeStall клампит, а не пропускает (И3).
    public int? StallMinutes { get; set; }
    public string? StallPolicy { get; set; }
}

// Шаблон процесса фичи. Он НЕ становится вторым рантаймом (разрез §0.2): конвейер ведёт
// оркестратор карточками TaskRoles; шаблон читают ровно в трёх точках создания/исполнения.
public class WorkflowTemplate
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public string Name { get; set; } = "";
    // Описание читает рекомендатель маршрута (разрез §5).
    public string? Description { get; set; }
    // +1 при каждом сохранении; старые версии НЕ храним (разрез §4).
    public int Version { get; set; }
    // Встроенный пресет ("full-cycle" | "fast-track"): удалить нельзя, сбросить к коду можно.
    // Сами пресеты — шаг B1b.
    public string? BuiltInKey { get; set; }
    // У проектного шаблона: от какого глобального форкнут.
    public WorkflowTemplateRef? BasedOn { get; set; }
    // Проектный opt-in (доработка по ревью 375311f0): форк — предпочтительный вариант новых
    // фич проекта. Рекомендатель подставляет форк вместо выбранного глобального шаблона, только
    // если пометка стоит, — без неё форк ничего не меняет, и у остальных проектов с единственным
    // форком поведение прежнее. False у старых записей: поле аддитивное, миграция не нужна.
    // У глобального шаблона смысла не имеет — стор сбрасывает его в глобальной области.
    public bool PreferForNewFeatures { get; set; }
    // Порядок списка = порядок маршрута.
    public List<WorkflowStage> Stages { get; set; } = [];
}

// Файл стора data/workflow-templates.json на диске (стор — шаг B1b). Глобальные шаблоны
// пишет только админ, проектные — владелец проекта (И8). Попадает в бэкап по умолчанию.
public class WorkflowTemplateFile
{
    // Версия формата файла; задаёт её стор (B1b), здесь поле только для чтения/записи.
    public int Version { get; set; }
    public List<WorkflowTemplate> Global { get; set; } = [];
    public Dictionary<string, List<WorkflowTemplate>> Projects { get; set; } = new(StringComparer.Ordinal);
}

// Предложение маршрута на эпике (TaskItem.WorkflowProposal, разрез §1): пишет только
// TaskManager.SetWorkflowProposal (рекомендатель, B4a). Скип-лист — только этапы Presence=optional.
public class WorkflowProposal
{
    public string TemplateId { get; set; } = "";
    // "global" | "project"
    public string Scope { get; set; } = "global";
    // Id снятых этапов (у линейных шаблонов id = роль).
    public List<string> Skipped { get; set; } = [];
    public string? Rationale { get; set; }
    public DateTime ProposedAt { get; set; }
    public string? Model { get; set; }
    // M2 (правило Андрея: человека зовём только при сомнении): нужен ли человек для выбора
    // этого маршрута. Дефолт — true: поле отсутствует или разбор не доверен = человек нужен
    // (fail-closed, WorkflowRecommender.ParseAndCut). false — только явный ответ модели
    // без допустимой причины сомнения.
    public bool NeedsHuman { get; set; } = true;
    // Причина сомнения — только из WorkflowDoubtReasons.All; любое другое значение → null.
    public string? DoubtReason { get; set; }
    // Причины рекомендателя по каждому optional-этапу (разрез d605d245 §1.3): id этапа →
    // короткий текст (≤120). Содержимое заполняет S-RC (WorkflowRecommender); здесь только
    // поле. Аддитивное nullable-поле: WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<string, string>? StageReasons { get; set; }
}

// Белый список причин сомнения (M2): почему рекомендатель зовёт человека. Строки, а не enum
// (тот же урок, что у WorkflowStagePresence). Числовой уверенности нет — только флаг и причина.
public static class WorkflowDoubtReasons
{
    // Ни один шаблон каталога не подходит под описание фичи.
    public const string NoFit = "no-fit";
    // Несколько шаблонов сравнимы, выбор неочевиден.
    public const string Ambiguous = "ambiguous";
    // Маршрут требует правок за пределами снятия optional-этапов.
    public const string CustomRoute = "custom-route";
    // Выбор неочевиден — однозначного решения по описанию нет.
    public const string LowConfidence = "low-confidence";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        NoFit, Ambiguous, CustomRoute, LowConfidence,
    };
}

// Источник подтверждения маршрута (FeatureWorkflow.ConfirmationSource, разрез 6c51a42a §1).
// Строки, а не enum (урок WorkflowStagePresence). human — ручное подтверждение (REST confirm);
// model — авто-выбор пригодного предложения модели; default — авто-выбор канонического «Полного
// цикла», когда пригодного ответа не было; agent — агентская смена маршрута по мандату человека
// (разрез 6fa30f10 §1): НЕ автоподбор — AutoConfirmed у него false. null — только записи до этой
// фичи: их источник выводится из ConfirmedByUser/AutoConfirmed (тот же fallback, что читает фронт).
// Пишет только TaskManager.
public static class WorkflowConfirmationSources
{
    public const string Human = "human";
    public const string Model = "model";
    public const string Default = "default";
    // M2 (разрез 6fa30f10 §1): агентская смена по мандату. Производные в единственной точке
    // (TaskManager.ConfirmWorkflow): ConfirmedByUser = (source==human), AutoConfirmed =
    // source∈{model,default} — agent автоподбором НЕ считается.
    public const string Agent = "agent";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Human, Model, Default, Agent,
    };
}

// Состояния мандата агентской смены маршрута (FeatureWorkflowMandate.State, разрез 6fa30f10 §1).
// Строки, а не enum (урок WorkflowStagePresence). expired — производный, в State не входит:
// now > ExpiresAt (срок абсолютный, переживает бэкап).
public static class FeatureWorkflowMandateStates
{
    public const string Active = "active";
    public const string Used = "used";
    public const string Revoked = "revoked";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Active, Used, Revoked,
    };
}

// Состояния заявки агентской смены маршрута (FeatureWorkflowChangeRequest.State, разрез §1).
// pending — ждёт человека; approved — применена одобрением; rejected — отклонена (в том числе
// при закрытии фичи); superseded — вытеснена новой заявкой или подтверждением человека.
public static class FeatureWorkflowChangeRequestStates
{
    public const string Pending = "pending";
    public const string Approved = "approved";
    public const string Rejected = "rejected";
    public const string Superseded = "superseded";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Pending, Approved, Rejected, Superseded,
    };
}

// Вид записи журнала смены маршрута (FeatureWorkflowChange.Kind): change — обычная смена
// маршрута; rollback — откат к прежнему маршруту (восстановление Previous целиком).
public static class FeatureWorkflowChangeKinds
{
    public const string Change = "change";
    public const string Rollback = "rollback";

    public static readonly IReadOnlySet<string> All = new HashSet<string>(StringComparer.Ordinal)
    {
        Change, Rollback,
    };
}

// Мандат агентской смены маршрута (TaskItem.WorkflowMandate, разрез 6fa30f10 §1): максимум один
// активный на эпик, одноразовый. Выдаёт только человек (REST, M3); MCP-пути выдачи нет. Действует,
// только пока отпечаток текущего маршрута равен BaseFingerprint — отдельной инвалидации при
// смене маршрута не нужно. Аддитивные поля; WhenWritingNull — формат старых записей и бэкапа
// не меняется, BackupSchema.Version не растёт.
public class FeatureWorkflowMandate
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public DateTime IssuedAt { get; set; }
    // Кто выдал: id человека (sub JWT), не сервисный токен — проверяет выдающий слой (M3).
    public string IssuedByUserId { get; set; } = "";
    // Абсолютное время истечения (1..168 ч от выдачи, по умолчанию 24 ч).
    public DateTime ExpiresAt { get; set; }
    // Отпечаток маршрута на момент выдачи (WorkflowChangeRules.Fingerprint): смена маршрута
    // любым путём делает мандат недействительным автоматически.
    public string BaseFingerprint { get; set; } = "";
    // Целевой шаблон и его область; null — тот же шаблон, разрешены только пропуски.
    public string? TargetTemplateId { get; set; }
    public string? TargetScope { get; set; }
    // Что агент МОЖЕТ снять: подмножество optional-этапов цели.
    public List<string> AllowedSkips { get; set; } = [];
    // Мандат выдан одобрением заявки → применить можно ровно её отпечаток (цель, что в заявке).
    public string? RequestId { get; set; }
    public string? RequestFingerprint { get; set; }
    // Текст человека (≤200) — зачем выдан.
    public string? Reason { get; set; }
    // FeatureWorkflowMandateStates; expired производный (now > ExpiresAt).
    public string State { get; set; } = FeatureWorkflowMandateStates.Active;
    public DateTime? UsedAt { get; set; }
    public string? UsedChangeId { get; set; }
}

// Заявка агентской смены маршрута (TaskItem.WorkflowChangeRequest, разрез §1): максимум одна
// pending на эпик, новая вытесняет прежнюю (superseded). Reason — НЕдоверенный текст агента
// (≤500): показывается простым текстом, серверным диффом не заменяется.
public class FeatureWorkflowChangeRequest
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public DateTime RequestedAt { get; set; }
    // Чат-источник хода агента и актор (null — из REST без чата).
    public string? BySessionId { get; set; }
    public string? ActorUserId { get; set; }
    public string? PersonaId { get; set; }
    public string TemplateId { get; set; } = "";
    public string Scope { get; set; } = "global";
    public List<string> Skipped { get; set; } = [];
    public string Reason { get; set; } = "";
    // Отпечаток маршрута на момент подачи заявки (CAS при одобрении: 409, если сменился).
    public string BaseFingerprint { get; set; } = "";
    // Отпечаток ЦЕЛЕВОГО маршрута, который агент просит.
    public string Fingerprint { get; set; } = "";
    // FeatureWorkflowChangeRequestStates.
    public string State { get; set; } = FeatureWorkflowChangeRequestStates.Pending;
}

// Запись журнала смены маршрута (TaskItem.WorkflowHistory, разрез §1): последние 10, FIFO
// (старше — отбрасываются при записи). Previous — ПОЛНАЯ копия маршрута, что действовал до
// смены: на неё опирается откат (Rollback восстанавливает Previous целиком, Gates включительно).
public class FeatureWorkflowChange
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public DateTime At { get; set; }
    // WorkflowConfirmationSources: human — подтверждение/откат/одобрение человека;
    // agent — применение мандата агентом.
    public string Source { get; set; } = WorkflowConfirmationSources.Human;
    public string? ActorUserId { get; set; }
    public string? SessionId { get; set; }
    public string? PersonaId { get; set; }
    public string? MandateId { get; set; }
    public string? RequestId { get; set; }
    public string? Reason { get; set; }
    // Маршрут, что действовал ДО записи (для отката); клонируется при записи, не общий объект.
    public FeatureWorkflow Previous { get; set; } = new();
    // FeatureWorkflowChangeKinds.
    public string Kind { get; set; } = FeatureWorkflowChangeKinds.Change;
}

// Оверрайд гейтов этапа человеком (F-A2-back, ADR-045 §2): Show/Approval этапов
// interview|plan|design правятся в диалоге подтверждения маршрута и замораживаются в RouteStage.
// Ключ — id этапа построенного маршрута; значение — что выставил человек (null — не менял).
// Executor не перекрывается. Правила и ошибки — WorkflowGraph.ApplyGates (вертикаль Tasks).
public record StageGateOverride(bool? Show, bool? Approval);

// Подтверждённый человеком маршрут эпика (TaskItem.Workflow, разрез §1, инвариант И7): единственный
// писатель — TaskManager.ConfirmWorkflow. Состав маршрута правкой шаблона не меняется.
public class FeatureWorkflow
{
    public string TemplateId { get; set; } = "";
    public string Scope { get; set; } = "global";
    // Граф маршрута после Resolve: замораживается при подтверждении и дальше от шаблона не зависит
    // (разрез 2 §1.2). Порядок списка — топологический порядок запуска.
    public List<RouteStage> Stages { get; set; } = [];
    // Id снятых этапов (у линейных шаблонов значения те же, что были ролями).
    public List<string> Skipped { get; set; } = [];
    public int ConfirmedVersion { get; set; }
    public DateTime ConfirmedAt { get; set; }
    public bool ConfirmedByUser { get; set; } = true;
    // M2/M3: true ставит только авто-путь подтверждения (M3), когда выбор маршрута был
    // очевиден. ConfirmedByUser не переделываем: подтверждение человеком и авто-путь —
    // разные поля. Миграции нет: старые записи без поля читаются как false.
    public bool AutoConfirmed { get; set; }
    // B1 (разрез 6c51a42a §1): источник подтверждения — словарь WorkflowConfirmationSources.
    // ConfirmedByUser/AutoConfirmed — производные от него в той же единственной точке записи
    // (TaskManager.ConfirmWorkflow): human → true/false, model|default → false/true. null —
    // старые записи (миграции нет): их читает fallback фронта. Аддитивное nullable-поле:
    // WhenWritingNull — формат старых записей и бэкапа не меняется, BackupSchema.Version не растёт.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? ConfirmationSource { get; set; }
    // B03: версия шаблона, обновление до которой человек отклонил («Оставить v1»). Предупреждение
    // «шаблон изменился» не отдаётся, пока версия шаблона не вырастет выше этого значения.
    // Пишет только TaskManager.KeepWorkflowVersion; новое подтверждение поле сбрасывает.
    public int? DismissedUpdateVersion { get; set; }
    // F-A2-back (ADR-045 §2): оверрайды гейтов человека из диалога подтверждения маршрута.
    // Применены к копиям этапов (WorkflowGraph.ApplyGates) и хранятся рядом с маршрутом, чтобы
    // обновлением «до vN» наследовались — так же, как Skipped (B03). Только применённые оверрайды;
    // null — оверрайдов не было. Аддитивное nullable-поле: WhenWritingNull — формат старых записей
    // и бэкапа не меняется, BackupSchema.Version не растёт (образец — ConfirmationSource выше).
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<string, StageGateOverride>? Gates { get; set; }
}

// Этап подтверждённого маршрута (разрез 2 §1.2): After — уже после обхода снятых этапов.
public class RouteStage
{
    public string Id { get; set; } = "";
    public string Role { get; set; } = "";
    public string? Lane { get; set; }
    // Имя, замороженное из шаблона в момент подтверждения (G7, И7): копируется в
    // WorkflowGraph.Resolve рядом с Id/Role/Lane. Из шаблона на лету не читается — иначе
    // правка шаблона после подтверждения меняла бы подтверждённый маршрут.
    public string? Title { get; set; }
    public List<string> After { get; set; } = [];
    // ─── Заморозка атрибутов этапа (разрез d605d245 §1.7) ───
    // Presence/Show/Approval/Executor копируются WorkflowGraph.Resolve рядом с Id/Role/Lane/Title
    // в момент подтверждения (единственный писатель — TaskManager.ConfirmWorkflow). null —
    // записи до v2: их дефолты разворачивает StageGates.For (единый резолвер, в бизнес-логике
    // `if (route.Stages…Approval)` не заводим). Исключение — явный признак «Approval задан
    // ЯВНО» (StageGates.IsApprovalExplicit): нужен S-AP для правила добавочного плана и
    // читается из сырого поля, а не из резолвера (дефолт false неотличим от явного).
    // Аддитивные nullable-поля: WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Presence { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? Show { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? Approval { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? Executor { get; set; }
    // Признак поиска (B1): копируется WorkflowGraph.Resolve из этапа шаблона рядом с гейтами в
    // момент подтверждения — правка шаблона после подтверждения признак не меняет. null —
    // записи до этой фичи: читаются как «не поиск». Аддитивное nullable-поле: WhenWritingNull —
    // формат старых записей и бэкапа не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? NoVerdict { get; set; }
    // Флаг требований фичи (шаг 2A): заморожен в момент подтверждения рядом с Show/Approval
    // (WorkflowGraph.Resolve) — правка шаблона после подтверждения не меняет подтверждённый
    // маршрут. null — записи до шага 2A: читаются как «по ситуации» без миграции.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? RequireRequirements { get; set; }
}

// Слепок этапа на задаче фичи (TaskItem.Stage, разрез §1/§4, инварианты И3/И4): пишет только
// TaskManager.Create из ТЕКУЩЕЙ версии шаблона; исполнитель читает только его, шаблон — никогда.
// Если шаблон удалён после подтверждения, поля этапа пусты (остаются TemplateId/Role).
public class StageSnapshot
{
    public string TemplateId { get; set; } = "";
    public int TemplateVersion { get; set; }
    public string Role { get; set; } = "";
    // Этап маршрута, к которому привязана задача (разрез 2 §1.3); у слепков до графа — пусто.
    public string StageId { get; set; } = "";
    public string? Lane { get; set; }
    // Предшественники из МАРШРУТА эпика на момент создания (не из шаблона); только id.
    public List<string> After { get; set; } = [];
    public PersonaSpecialty? Specialty { get; set; }
    public string? PersonaId { get; set; }
    public string? Prompt { get; set; }
    // Текст этапа «Оркестратору после доклада» (фича 446f75cc): копия из ТЕКУЩЕЙ версии
    // шаблона при создании задачи (TaskManager.BuildStageSnapshot). Читает только адресат
    // реакции (OrchestratorReportHint.Build), исполнитель — никогда (И4/И8). Слепки до этой
    // фичи не содержат — читаются как «не задан» без миграции. Ветка «шаблон или этап не
    // найден» остаётся без поля (null). Аддитивное nullable-поле: WhenWritingNull — формат
    // старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? OnReportPrompt { get; set; }
    // Варианты текста реакции по исходам доклада (фича 446f75cc, контракт v1 §1/§3, шаг B1b):
    // ГЛУБОКАЯ копия словаря этапа шаблона при создании задачи (TaskManager.BuildStageSnapshot)
    // — слепок неизменен: правка словаря шаблона после создания задачу не трогает снимок
    // (копия, не ссылка). Текст привязан к роли и режиму поиска этапа: если этап шаблона
    // с этим id расходится с замороженным маршрутом (Role или NoVerdict), снимок не получает
    // ни словарь, ни общий текст (OnReportPrompt) — они принадлежат другому этапу;
    // переименование (Title) расхождением не считается. Слепки до шага поля не содержат —
    // читаются как «не задан» без миграции. Аддитивное nullable-поле: WhenWritingNull —
    // формат старых записей и бэкапа не меняется, BackupSchema.Version не растёт.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public Dictionary<string, string>? OnReportPromptsByOutcome { get; set; }
    public string? TierStrong { get; set; }
    public string? TierMedium { get; set; }
    public string? TierWeak { get; set; }
    // Ячейки усилия этапа (шкала ModelCellRules.EffortScale): копируются из шаблона при
    // создании задачи и читаются резолвером из слепка (шаблон никогда не читается, И4).
    // Слепки до этой фичи не содержат — читаются как «не задано» без миграции.
    // Аддитивные nullable-поля: WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortStrong { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortMedium { get; set; }
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public string? EffortWeak { get; set; }
    public ModelTier? DefaultTier { get; set; }
    public List<string>? DisallowedTools { get; set; }
    public List<string>? McpAllow { get; set; }
    // Уже после WorkflowRules.NormalizeStall.
    public int? StallMinutes { get; set; }
    public string? StallPolicy { get; set; }
    // Явный признак поиска (B1): копируется TaskManager.BuildStageSnapshot из замороженного
    // RouteStage.NoVerdict; единственное основание отличать поиск от обычного ревью. Слепки
    // до этой фичи поля не содержат — читаются как «не задано» без миграции. Аддитивное
    // nullable-поле: WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? NoVerdict { get; set; }
    // Флаг требований фичи этапа (шаг 2A): копируется из RouteStage (заморозка подтверждённого
    // маршрута, не из текущего шаблона) при создании задачи — исполнитель читает только слепок
    // (И4), а подтверждённый маршрут не читает свежую настройку задним числом. Слепки до шага
    // 2A его не содержат — читаются как «по ситуации» без миграции. Аддитивное nullable-поле:
    // WhenWritingNull — формат старых записей не меняется.
    [System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)]
    public bool? RequireRequirements { get; set; }
}
