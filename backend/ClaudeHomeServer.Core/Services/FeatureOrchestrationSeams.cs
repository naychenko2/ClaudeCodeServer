using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Composition;

// Швы конвейера фич для вертикали Tasks (она не видит ни Llm, ни SessionManager): счётчик
// локальных исполнителей в хвосте хода оркестратора и серверный пинок при их простое.
// Реализации ставит Main (Program.cs); нет реализации — секция и пинок молчат.

// Локальный исполнитель: персона-исполнитель, чья модель для её тира разворачивается в
// локального провайдера (UserModelTierResolver.ModelFor + IModelResolver.IsLocal).
public sealed record LocalExecutor(string PersonaId, string Name);

// Локальный ход задачи: её эффективная модель (тир задачи → модель/тир персоны → слот
// владельца) разворачивается в локального провайдера. Одно физическое место на движке.
// PersonaName — имя персоны задачи (null — у задачи нет персоны).
public sealed record LocalTaskTurn(string? PersonaName);

// Слоты локального движка по счётчику допуска ходов (LocalEngineBusyTracker): Limit —
// MaxConcurrentTurns провайдера, Busy — занятые слоты (любые ходы и фон, не только задачи),
// Queued — ждут допуска. Кто-то ждёт — свободного места нет, даже если счётчик его показывает.
public sealed record LocalEngineSlots(int Limit, int Busy, int Queued)
{
    public int Free => Queued > 0 ? 0 : Math.Max(0, Limit - Busy);
}

public interface ILocalExecutorRoster
{
    // Локальные персоны-исполнители владельца, доступные в проекте. Пусто — их нет или
    // локальный провайдер выключен.
    IReadOnlyList<LocalExecutor> For(string ownerId, string? projectId);

    // Ход задачи на локальном движке: эффективная модель задачи (тот же порядок, что при
    // запуске хода, — ModelAssignmentResolver.ExecutorModel) разворачивается в локального
    // провайдера. Считаются НЕ только исполнители: ревью, доработка и хвост фичи с
    // переопределённым тиром занимают тот же слот движка. null — ход не локальный.
    LocalTaskTurn? LocalTurnOf(TaskItem task, string ownerId);

    // Слоты движков, на которые разворачиваются локальные исполнители контекста (несколько
    // провайдеров — сумма). null — локальных исполнителей нет.
    LocalEngineSlots? SlotsFor(string ownerId, string? projectId);
}

// Итог сверки карточки сдачи (S2, TryRecoverCompletionReportAsync):
// Restored — карточка на месте (записана сверкой или уже была), решение по реакции принято;
// Duplicate — карточка и замок уже на месте (или замок заняла живая доставка) — ничего не
// сделано; Suppressed — доклад законно подавлен (не делегирован, вынесен в корень, нет
// целевого чата) — карточка не воскресает; Deferred — карточка на месте, реакция отложена
// (пауза или ожидание решения человека — поставлена пометка отложенной реакции);
// Skipped — не кандидат или запись не удалась — повтор на следующем тике.
public enum CompletionRecoveryResult
{
    Restored,
    Duplicate,
    Suppressed,
    Deferred,
    Skipped,
}

// Карточка в ключевой чат фичи — та же доставка, что у карточек снятия паузы
// (TaskExecutionService.DeliverKeyChatCardAsync). false — доставить не удалось.
public interface IKeyChatCardSender
{
    Task<bool> TrySendAsync(string sessionId, string text);

    // S-DL: карточка результата этапа (interview/plan/design) в ключевой чат — идемпотентна
    // по Id карточки (stage-result:{taskId}:v{N}): две доставки одного Done (событие + тик
    // будильника фичи) дают одну карточку. Карточка пишется в историю БЕЗ пробуждения чата
    // (автохода нет). Реализация — TaskExecutionService (PublishStageResultCoreAsync);
    // дефолт — «не доставлено»: реализователи, не знающие о карточках этапа, их не публикуют,
    // а сверка FeatureWatchService повторит попытку на следующем тике.
    Task<bool> TryPublishStageResultAsync(string sessionId, TaskItem task) => Task.FromResult(false);

    // S2: сверка карточки сдачи step/rework (зовёт FeatureWatchService на старте и на тике
    // будильника — рядом со сверкой карточек этапа S-DL). Восстанавливает потерянную карточку
    // доклада: предикат кандидата, резолвер адресата и причины гашения — те же, что у живого
    // пути (TaskExecutionService.TryDeliverCompletionAsync); карточка пишется через
    // AppendStoredOnceAsync с предикатом цикла сдачи, перед реакцией — CAS
    // TryMarkCompletionDelivered. Реакция — только если фича не на паузе, эпик не ждёт
    // решения человека, ревью не начато и в очереди адресата нет отложенной реакции.
    // Дефолт — Skipped: реализователи, не знающие о сверке, ничего не восстанавливают,
    // а сверка повторит попытку на следующем тике.
    Task<CompletionRecoveryResult> TryRecoverCompletionReportAsync(TaskItem task)
        => Task.FromResult(CompletionRecoveryResult.Skipped);
}

// Эскалация сторожа фичи (В2-W2, orchestrator-guard): публикация карточки FeatureStalled
// в ключевой чат фичи и гашение открытой карточки по id. Реализация — в Main поверх ядра
// штаба (хук EscalationRaiser даёт карточку + уведомление + push; гашение — тем же ядром
// ResolveEscalationAsync с CAS, что у кнопки человека). false — не удалось.
public interface IFeatureEscalationChannel
{
    // Опубликовать карточку остановки фичи в чат. false — чата нет или публикация не удалась:
    // признак «эскалировано» сторож в этом случае не ставит и попытается снова на следующем тике.
    Task<bool> PublishAsync(string sessionId, TeamEscalation card);

    // Погасить открытую карточку по id тем же ядром CAS (ResolveEscalationAsync): у сторожа —
    // гашение по факту сдвига фичи (правило Ф1), подпись «Снят штабом: <note>». false —
    // карточки нет или она уже погашена.
    Task<bool> ResolveByIdAsync(string sessionId, string escalationId, string note);
}

// Действия человека по карточке FeatureStalled («Продолжить», «Пауза», «Взять вручную»):
// реализация — в вертикали Tasks (FeatureWatchService — он владеет состоянием сторожа),
// вызов — из Main (TeamDecisionService) ПОСЛЕ выигранного CAS ядра. Вертикаль Tasks на
// Main/Team не ссылается.
public interface IFeatureStallActionHandler
{
    // actionId — id кнопки карточки (continue | pause | take_manual); featureId — id эпика
    // (поле TaskId карточки). Исключения глотает вызывающая сторона с логом — карточка
    // уже погашена CAS'ом, ход-реакции у этого вида нет.
    Task HandleAsync(string ownerId, string featureId, string escalationId, string actionId);
}

// Сброс бюджета пробуждений фичи (доработка B2, ревью 0c86cb0d, пункт 1): переключение
// режима штаба — явное действие человека, сбрасывающее накопительный счётчик пробуждений
// И серию без продвижения. Накопительный счётчик всю штабную жизнь копился скрыто
// (продвижением не сбрасывался), и выключение режима (TeamImplement=null) возвращало
// гейт к нему: без сброса у бывшей штабной фичи немедленная карточка «Бюджет пробуждений
// исчерпан» и остановка пробуждений до «Продолжить». Реализация — в вертикали Tasks
// (FeatureWatchService владеет состоянием сторожа); нет реализации (Tasks выключена или
// не прогрета) — сброса нет, поведение прежнее. Исключения глотает вызывающая сторона
// с логом: сбой сброса не должен ронять переключение режима.
public interface IFeatureWakeBudget
{
    // Сбросить бюджет пробуждений фичи: ownerId — владелец, featureId — эпик
    // (SessionTeamImplement.FeatureId на момент переключения режима; легаси-штаб без
    // фичи не вызывается — сбрасывать нечего).
    Task ResetAsync(string ownerId, string featureId);
}

// Вердикт движка на пробуждение фичи (ADR-043 §4, шаг A3): Mine — движок пробуждение забрал
// (штаб-фича: раздать следующую волну, гейт-карточку «Волна N закрыта» или таймаут волны);
// NotMine — фича не движковая, вызывающий идёт дальше (общее напоминание).
public enum FeatureWakeVerdict
{
    Mine,
    NotMine,
}

// Шов движка фичи (ADR-043 §4, шаг A3): пробуждение (тик FeatureWatchService) спрашивает
// движок, своя ли это фича. Реализация — в Main (Services/Team/TeamFeatureEngineWake.cs,
// шаг C2C3); при выключенной Tasks — NoFeatureEngineWake (инвариант I9). В шаге A3 шов
// ещё НЕ зовётся: без реализации поведение прежнее. Ошибка шва не валит BackgroundService:
// вызывающая сторона логирует и считает ответ NotMine.
public interface IFeatureEngineWake
{
    // Пробуждение фичи: ownerId — владелец, featureId — эпик, keySessionId — ключевой чат,
    // nowUtc — момент тика. Движок для штаб-фичи решает сам (волна, гейт-карточка, таймаут
    // волны), для остального — NotMine.
    Task<FeatureWakeVerdict> WakeAsync(string ownerId, string featureId, string keySessionId, DateTime nowUtc);
}

// IFeatureEngineWake при выключенной подсистеме tasks (ADR-043 I9): фич нет — пробуждений
// нет. Образец — NoFeatureChatLinks (заглушка регистрируется в CoreRegistration при
// выключенной Tasks); настоящая реализация приедет с C2C3 (TeamFeatureEngineWake).
public sealed class NoFeatureEngineWake : IFeatureEngineWake
{
    public Task<FeatureWakeVerdict> WakeAsync(string ownerId, string featureId, string keySessionId, DateTime nowUtc)
        => Task.FromResult(FeatureWakeVerdict.NotMine);
}
