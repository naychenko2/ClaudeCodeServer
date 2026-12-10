using System.Collections.Concurrent;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Services.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Composition;

/// <summary>
/// Продолжение операции старта фичи после записи маршрута (B3 разреза «Персоны заводят фичи
/// сами»): первый ход оркестратора мог закончиться до подтверждения маршрута (он приходит
/// фоном или человеком позже). Подписка на единственный сигнал <see cref="TaskManager.WorkflowRouteRecorded"/> —
/// будет только чат accepted-операции старта: для эпика без операции, соседней карточки или
/// SignalR-пути здесь ничего не происходит.
///
/// Шов тот же, что у саги B2: маркер <c>ccs-feature-route:{epicId}</c> в истории/очереди/
/// DeviceWaitQueue — крах после маркера лечится поиском, а не вторым сообщением; состояние
/// <c>RouteContinuation</c> в FeatureStartStore (CAS claim/mark) — из двух одновременных
/// сигналов ровно один победитель. Restart между confirm и send закрывает startup recovery
/// по незакрытым записям (pending и окно «Flush прошёл, claim не записан»); pause — продолжение
/// ждёт resume (тот же <see cref="TryDeliverAsync"/>);
/// занятый чат — очередь (<see cref="SessionManager.SendOrEnqueueAsync"/>, ход depth=0).
/// Доставка — существующий <c>SendOrEnqueueAsync</c> без suppressTasksExecute: ход продолжения
/// делает cut и его запуск штатными гейтами, DelegatedTurnGate/FeatureRouteLaunchRefusal не меняются.
///
/// S-IVS: обработчик сигнала синхронно стартует interview-этап для ЛЮБОГО эпика
/// (<see cref="FeatureInterviewStarter"/>, до ContinueAsync), и там же в TryDeliverAsync
/// (recovery/resume): текст продолжения решается маршрутом (исходом старта), а не наличием
/// задачи — «сначала интервью, cut до брифа не создавай» либо прежний текст про cut.
/// </summary>
public sealed class FeatureStartContinuationService : IHostedService
{
    private readonly FeatureStartStore _starts;
    private readonly TaskManager _tasks;
    private readonly SessionManager _sessions;
    private readonly ILogger<FeatureStartContinuationService>? _log;
    // S-IVS: старт interview-этапа после подтверждения маршрута — единое тело с режимом штаба
    // (TeamEnableService). Зовётся синхронно в обработчике сигнала (для ЛЮБОГО эпика, с
    // операцией старта и без) и в TryDeliverAsync (recovery/resume).
    private readonly FeatureInterviewStarter _interviewStarter;

    public FeatureStartContinuationService(
        FeatureStartStore starts,
        TaskManager tasks,
        SessionManager sessions,
        FeatureInterviewStarter interviewStarter,
        ILogger<FeatureStartContinuationService>? log)
    {
        _starts = starts;
        _tasks = tasks;
        _sessions = sessions;
        _interviewStarter = interviewStarter;
        _log = log;
        // Подписка на единственный сигнал «маршрут записан» — в конструкторе синглтона, как у
        // остальных подписчиков TaskManager (TaskExecutionService.PregateEscalated).
        // S-IVS: interview-этап стартует СИНХРОННО и для любого эпика — до продолжения: текст
        // продолжения строится по исходу старта, и interview-задача должна существовать к
        // моменту побудки. ContinueAsync — fire-and-forget: путь подтверждения (REST/авто-фон)
        // не ждёт нашу доставку; исключения остаются здесь, в фоновом сервисе.
        tasks.WorkflowRouteRecorded += epic =>
        {
            _interviewStarter.TryStart(epic.Id);
            _ = ContinueAsync(epic.OwnerId ?? "", epic.Id);
        };
    }

    // Маркер сообщения продолжения: та же роль, что ccs-feature-start у инициатора (B2) —
    // факт доставки ищется в очередях/истории, а не доверяется флагу намерения.
    public static string Marker(string epicId) => $"ccs-feature-route:{epicId}";

    // Плашка в ленте (тот же приём, что «Напоминание исполнителю»): служебная реплика
    // остаётся разделителем, а не пузырём с сырым текстом.
    internal const string StaffNote = "Продолжение старта фичи: маршрут подтверждён";

    // Per-epic сериализация попыток: два одновременных сигнала одного эпика дают ровно одну
    // подачу — проигравший под gate перечитывает состояние и видит sent.
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _gates = new(StringComparer.Ordinal);

    // Тестовый шов (образец PlanReplaceInterleaveHook): вызывается после завершения попытки
    // продолжения, с любым исходом. В проде — null.
    internal Action<string>? TestAfterTryDeliver { get; set; }

    // IHostedService: startup recovery — accepted + не sent + живой подтверждённый маршрут:
    // крах между claim и send (pending) и окно «Flush прошёл, claim не записан» (None, хвост
    // ревью R-B3 №2) закрываются здесь: после записи маршрута нового сигнала не будет, и
    // потерянная в этом окне побудка не вернулась бы никогда. Факт «маршрут записан» держит
    // эпик (I7: единственный писатель Workflow — ConfirmWorkflow, в проде его не гасят),
    // поэтому recovery опознаёт окно по эпику, а claim с причиной — единственная запись
    // продолжения. Записи без подтверждённого маршрута не трогаем: побудки не было и нет
    // факта, который её требует; старые операции B2-эпоры с подтверждённым маршрутом
    // попадают здесь же — инвариант «accepted + маршрут + не sent → ровно одна побудка»
    // важнее прежнего исключения «при старте кода не будим».
    // Первый старт после выкатки даёт разовую волну побудок в старые чаты (каждая такая запись
    // будится ровно один раз) — это ожидаемо и учтено на гейте мержа, а не дефект recovery.
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        foreach (var r in _starts.AllRecords())
        {
            if (r.State != FeatureStartState.Accepted) continue;
            if (r.RouteContinuation == FeatureStartRouteContinuation.Sent) continue;
            try
            {
                if (r.RouteContinuation == FeatureStartRouteContinuation.None)
                {
                    // Окно «Flush прошёл, claim не записан»: факт записанного маршрута держит
                    // только эпик; без него побудки не было и требовать нечего. Claim с причиной
                    // — единственная запись, переводящая эту запись в pending, и диагностика на
                    // случай второго краха между здесь и доставкой.
                    var epic = _tasks.GetById(r.ReservedEpicId);
                    if (epic is null || epic.Workflow is null) continue;
                    _starts.TryClaimRouteContinuation(r.TenantOwnerId, r.ReservedEpicId,
                        "маршрут записан, продолжение не доставлено — startup recovery");
                }
                await TryDeliverAsync(r.TenantOwnerId, r.ReservedEpicId);
            }
            catch (Exception ex)
            {
                // Сбой одной записи (например, чтение битого чата) не смеет лишать остальных их
                // побудки до следующего старта — хвост ревью R-H-B3 №2: try на уровне записи.
                // Причина — в логе; запись остаётся pending со своей причиной и доведётся
                // следующим сигналом, resume или повторным recovery.
                _log?.LogWarning(ex, "feature-continuation {Epic}: startup recovery споткнулся о запись — остальные не тронуты", r.ReservedEpicId);
            }
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    private async Task ContinueAsync(string tenantOwnerId, string epicId)
    {
        try
        {
            await TryDeliverAsync(tenantOwnerId, epicId);
        }
        catch (Exception ex)
        {
            _log?.LogWarning(ex, "feature-continuation {Epic}: продолжение не дошло", epicId);
        }
    }

    /// <summary>
    /// Единственная точка продолжения: событие, resume после паузы и startup recovery сходятся
    /// здесь — повтор всегда идемпотентен по состоянию стора и маркеру. Возвращает, была ли
    /// побудка доставлена (или уже была доставлена ранее — маркер).
    /// </summary>
    public async Task<bool> TryDeliverAsync(string tenantOwnerId, string epicId)
    {
        var gate = _gates.GetOrAdd(epicId, static _ => new SemaphoreSlim(1, 1));
        await gate.WaitAsync();
        try
        {
            var record = _starts.FindByEpic(tenantOwnerId, epicId);
            if (record is null) return false; // эпик без операции старта: продолжение не наше
            if (record.State != FeatureStartState.Accepted) return false; // будим только accepted-операции
            if (record.RouteContinuation == FeatureStartRouteContinuation.Sent) return false; // после sent — не будит повторно
            if (record.RouteContinuation == FeatureStartRouteContinuation.None
                && !_starts.TryClaimRouteContinuation(tenantOwnerId, epicId))
                return false; // проигравший CAS двух одновременных сигналов

            var epic = _tasks.GetById(epicId);
            if (epic is null)
            {
                // Удаление после accepted — терминальный конфликт без воскрешения (то же правило,
                // что у саги): ни второго чата, ни новых попыток.
                _starts.MarkRouteContinuationSent(tenantOwnerId, epicId, "feature_start_conflict: эпик удалён");
                return false;
            }
            if (epic.Workflow is null)
            {
                // Маршрута ещё нет: продолжать нечем (страховка recovery). Причина пишется —
                // «вечный pending» без неё недиагностируем (хвост ревью R-B3 №3). Не закрываем
                // терминально: подтверждение маршрута придёт позже своим сигналом и доведёт
                // занятое до одной подачи (тот же порядок, что у PausedFeature_DefersUntilResume).
                _starts.NoteRouteContinuationPending(tenantOwnerId, epicId, "маршрут ещё не подтверждён");
                return false;
            }
            if (epic.Hold is not null)
            {
                // Фичу на паузе не будим: продолжение остаётся pending с причиной; снятие паузы
                // (TaskExecutionService) вызывает этот же метод — не новое событие.
                _starts.NoteRouteContinuationPending(tenantOwnerId, epicId, "фича на паузе");
                return false;
            }

            var chat = _sessions.GetById(record.ReservedChatId);
            if (chat is null)
            {
                _starts.MarkRouteContinuationSent(tenantOwnerId, epicId, "feature_start_conflict: чат фичи удалён");
                return false;
            }

            // Cut уже запущен или сделан первым ходом: продолжение не нужно. Созданный, но
            // не запущенный cut побудку не отменяет — именно ради него она и нужна.
            var cutStarted = _tasks.GetByOwner(tenantOwnerId).Any(t =>
                t.FeatureId == epicId && t.Role == TaskRoles.Cut
                && t.Status is TaskItemStatus.InProgress or TaskItemStatus.Done);
            if (cutStarted)
            {
                _starts.MarkRouteContinuationSent(tenantOwnerId, epicId, "skipped: cut уже запущен");
                return false;
            }

            // Факт прошлой доставки: маркер в очереди/ожидании устройства/истории — предыдущий
            // процесс подал и умер до отметки; второе сообщение не нужно.
            var marker = Marker(epicId);
            if (chat.DeviceWaitQueue?.Any(m => m.Text.Contains(marker, StringComparison.Ordinal)) == true
                || _sessions.GetPending(record.ReservedChatId).Any(q => q.Text.Contains(marker, StringComparison.Ordinal)))
            {
                _starts.MarkRouteContinuationSent(tenantOwnerId, epicId, "маркер уже в очереди");
                return true;
            }
            var history = await _sessions.GetHistoryAsync(record.ReservedChatId);
            if (history.OfType<StoredUserMessage>().Any(m => m.Text.Contains(marker, StringComparison.Ordinal)))
            {
                _starts.MarkRouteContinuationSent(tenantOwnerId, epicId, "маркер уже в истории");
                return true;
            }

            // S-IVS: interview-этап стартует здесь — путь recovery и resume (сигнал уже потерян
            // или не приходил). Исход решает текст продолжения: сначала интервью, либо
            // «интервью не начато — доложи человеку», без cut. Идемпотентно с обработчиком
            // сигнала (замок RecordInterviewStart) — повтор не дублирует задачу.
            var outcome = _interviewStarter.TryStart(epicId);

            // Доставка — существующий SendOrEnqueueAsync: занятый чат = очередь (busy=queue),
            // прямой путь = автоход depth=0 (тот же DepthZero, что у остальных служебных ходов);
            // без suppressTasksExecute: ход продолжения делает cut и его запуск штатными гейтами.
            try
            {
                await _sessions.SendOrEnqueueAsync(record.ReservedChatId, BuildContinuation(epicId, outcome.Outcome),
                    senderOrigin: FeatureStartService.SenderOrigin, silent: true, staffNote: StaffNote,
                    kind: PendingKind.Report);
            }
            catch (Exception ex)
            {
                // Отказ приёма/QueueFull/сбой подачи: остаётся pending с причиной — повторит
                // следующее событие, resume или startup recovery.
                _starts.NoteRouteContinuationPending(tenantOwnerId, epicId, ex.Message);
                _log?.LogWarning(ex, "feature-continuation {Epic}: продолжение не доставлено — остаётся pending", epicId);
                return false;
            }
            _starts.MarkRouteContinuationSent(tenantOwnerId, epicId);
            return true;
        }
        finally
        {
            gate.Release();
            TestAfterTryDeliver?.Invoke(epicId);
        }
    }

    // Текст продолжения: инструкция и маркер; данные маршрута — в эпике, текст их не дублирует
    // (тот же принцип, что у инициатора B2: сервер не отвечает за чужой текст).
    // S-IVS: решается исходом старта interview-этапа (то есть МАРШРУТОМ), а не наличием
    // задачи: этап есть и задача создана — «сначала интервью, cut до брифа не создавай»;
    // нет живого ключевого чата / сбой — «интервью не начато, доложи человеку», без cut;
    // этапа interview в маршруте нет — прежний текст про cut. Чистая функция от (epicId,
    // исход): порядок «продолжение раньше TryStart» и обратный дают одинаковый текст.
    internal static string BuildContinuation(string epicId, FeatureInterviewStartOutcome outcome) => outcome switch
    {
        FeatureInterviewStartOutcome.Started => $"""
            Маршрут фичи подтверждён и записан — твой первый ход завершился до этого.

            Маркер продолжения: <!-- {Marker(epicId)} -->
            Эпик фичи: {epicId}

            Что делать:
            1. Перечитай маршрут эпика через tasks_get (id выше) — в этом сообщении маршрута нет.
            2. В маршруте есть этап interview: interview-задача уже создана — запусти её через tasks_run_executor. Cut до брифа не создавай.

            Другие этапы не запускай, план дальше интервью не планируй, мерж и выкатку не делай.
            """,
        FeatureInterviewStartOutcome.NoLiveKeyChat or FeatureInterviewStartOutcome.Failed => $"""
            Маршрут фичи подтверждён и записан — твой первый ход завершился до этого.

            Маркер продолжения: <!-- {Marker(epicId)} -->
            Эпик фичи: {epicId}

            Что делать:
            1. Перечитай маршрут эпика через tasks_get (id выше) — в этом сообщении маршрута нет.
            2. В маршруте есть этап interview, но интервью не начато ({(outcome == FeatureInterviewStartOutcome.NoLiveKeyChat ? "живой ключевой чат не найден" : "сбой старта")}): доложи человеку. Cut не создавай.

            Другие этапы не запускай, план дальше интервью не планируй, мерж и выкатку не делай.
            """,
        _ => $"""
            Маршрут фичи подтверждён и записан — твой первый ход завершился до этого.

            Маркер продолжения: <!-- {Marker(epicId)} -->
            Эпик фичи: {epicId}

            Что делать:
            1. Перечитай маршрут эпика через tasks_get (id выше) — в этом сообщении маршрута нет.
            2. Если в маршруте есть этап cut: сначала проверь карточки фичи — если cut уже создан, второй не создавай, просто запусти существующий через tasks_run_executor; если его нет — создай и запусти только его штатными tasks_create role=cut и tasks_run_executor.
            3. Если этапа cut в маршруте нет: закончи ход коротким докладом о подтверждённом маршруте.

            Другие этапы не запускай, план дальше cut не планируй, мерж и выкатку не делай.
            """
    };
}
