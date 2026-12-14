using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Sessions;

// Состояние очереди занятой сессии и его файл (pending.json): постановка с дедупом,
// восстановление при загрузке с отсевом просроченного, снимки очереди клиенту, персист
// заморозки. Вынесен из SessionManager (S3-2, docs/research/session-manager-split-2026-11.md §1).
// Лок файла очереди — entry.PendingLock (на записи SessionEntry), ключ тот же: по сессии,
// не по экземпляру этой роли; перенос кода его не меняет.
// Разрыв цикла «очередь → приём хода»: при переходе очереди 0→1 под свободным чатом
// постановка форсирует разбор (DrainNextPendingAsync) — это рекурсия, сейчас живущая внутри
// SessionManager; здесь она названа швом Lazy<ITurnStarter> (S3-0 §3, единственный
// допустимый способ такой связи).
// Зависимостей четыре (store, chatHistory, history, lazyTurnStarter): в таблице S3-0 было
// три (store, ChatHistoryService, config) — config этим методам не нужен (в телах не
// встречается), зато нужны SessionHistory (плашка просроченного пишет карточку в историю)
// и шов ITurnStarter. Класс public ТОЛЬКО потому, что он параметр публичного конструктора
// SessionManager (CS0051) и DI нужен публичный конструктор; обход фасада закрывает сторож
// формы ядра (правило 4).
// Имя — PendingQueueService, а не PendingQueue из плана S3-0: в этом же namespace живёт
// коллекция состояния очереди (PendingQueue на SessionEntry.Pending) — роль и её данные
// названы по-разному, чтобы вызывающий не путал хранение с обслуживанием. Суть роли — §1 плана.
public sealed class PendingQueueService
{
    private readonly SessionStore _store;
    private readonly ChatHistoryService _history;
    private readonly SessionHistory _sessionHistory;
    private readonly Lazy<ITurnStarter> _turnStarter;
    private readonly ILogger<PendingQueueService> _log;

    public PendingQueueService(
        SessionStore store,
        ChatHistoryService chatHistory,
        SessionHistory history,
        Lazy<ITurnStarter> turnStarter,
        ILogger<PendingQueueService> log)
    {
        _store = store;
        _history = chatHistory;
        _sessionHistory = history;
        _turnStarter = turnStarter;
        _log = log;
    }

    // Потолок очереди на сессию: агент может ретраить, а занятый чат — стоять долго.
    // Переполнение — честный отказ вызывающему, а не молчаливая потеря.
    internal const int MaxPendingPerSession = 10;

    // Тестовый барьер гонки постановки (ревью 2500323f): awaited ДО замка CAS по ClaimedSteerIds
    // — единственный await пути EnqueuePendingAsync до этого замка, то есть точка, где тест
    // может детерминированно держать вызов в окне «проверка ключа пройдена, CAS ещё не сделан».
    // Аргументы — kind/steerId/steerModelReplay: чтобы тест выбрал, какой из двух вызовов той
    // же пары держать. internal только для белого теста MidTurnSteeringPathTests (15f);
    // в проде не ставится.
    internal Func<PendingKind, string?, bool, Task>? TestBarrierBeforeClaimAsync;

    // --- Персистентность очереди отложенных сообщений (pending.json) ---

    // Срок годности восстановленного сообщения: старше — не оживляем, чтобы не будить чаты
    // недельной давности (в историю ложится плашка «не доставлено»).
    internal static readonly TimeSpan PendingRestoreMaxAge = TimeSpan.FromHours(24);

    internal void AttachPendingPersistence(SessionEntry entry) =>
        entry.Pending.Changed = () => PersistPending(entry);

    // Запись очереди и заморозки. Берёт PendingLock сам (замок реентерабелен): QueueFrozen
    // пишется и вне замка, а две параллельные записи одного файла не должны разъезжаться.
    internal void PersistPending(SessionEntry entry)
    {
        try
        {
            lock (entry.PendingLock)
            {
                var key = SessionHistory.HistoryKeyOf(entry.Info);
                _history.SavePending(key, new PendingQueueFile(entry.QueueFrozen, entry.Pending.ToList()));
                // Чат получил ClaudeSessionId уже после первой записи — файл под id чата устарел
                if (key != entry.Info.Id) _history.SavePending(entry.Info.Id, new PendingQueueFile(false, []));
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[PendingQueueService] Очередь чата {entry.Info.Id} не записана: {ex.Message}");
        }
    }

    // Загрузка очереди на старте: свежие сообщения — в Pending (в том же порядке), старше срока —
    // в ExpiredOnRestore (плашку пишет DrainRestoredPendingAsync). Файл читаем ДО подключения
    // Changed: восстановление не должно писать диск, пока не отсеяли просроченное.
    // Колбэк SessionStore.Load(onLoaded) при сборке указывает именно на этот метод.
    internal void Restore(SessionEntry entry)
    {
        try
        {
            var state = _history.LoadPending(SessionHistory.HistoryKeyOf(entry.Info))
                ?? (entry.Info.ClaudeSessionId is not null ? _history.LoadPending(entry.Info.Id) : null);
            if (state is { Items.Count: > 0 })
            {
                var now = DateTime.UtcNow;
                var fresh = state.Items.Where(m => now - m.EnqueuedAt <= PendingRestoreMaxAge).ToList();
                var expired = state.Items.Where(m => now - m.EnqueuedAt > PendingRestoreMaxAge).ToList();
                entry.Pending.Restore(fresh);
                entry.QueueFrozen = state.Frozen;
                entry.PendingRestored = fresh.Count > 0;
                if (expired.Count > 0) entry.ExpiredOnRestore = expired;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"[PendingQueueService] Очередь чата {entry.Info.Id} не прочитана: {ex.Message}");
        }
        AttachPendingPersistence(entry);
        if (entry.ExpiredOnRestore is not null) PersistPending(entry);
    }

    internal async Task AppendPendingExpiredCardAsync(string sessionId, SessionEntry entry, List<QueuedMessage> expired)
    {
        const string reason = "pending_expired";
        var text = expired.Count == 1
            ? "Не доставлено: сервер перезапускался, а сообщение в очереди устарело (старше 24 ч)"
            : $"Не доставлено: сервер перезапускался, а {expired.Count} сообщений в очереди устарели (старше 24 ч)";
        await _sessionHistory.AppendStoredAsync(sessionId, new StoredWorkLoopStoppedMessage(reason, text),
            new WorkLoopStoppedMessage(reason, text));
    }

    // === Очередь сообщений занятой сессии ===

    // Поставить сообщение в очередь занятой сессии. Дедуп по (текст, отправитель) — ТОЛЬКО
    // для агентских: прежний контракт chats_send советовал ретраить при отказе, и наивный
    // агент насыпал бы дублей одного и того же текста. Человек может осознанно слать
    // повторы («ещё раз», «продолжи») — его сообщения не дедупятся.
    internal async Task<SendAndWaitResult> EnqueuePendingAsync(string sessionId, SessionEntry entry,
        string text, string? senderPersonaId, string? senderOrigin, int agentDepth,
        bool silent = false, bool suppressTasksExecute = false, string? senderChatName = null,
        PendingKind kind = PendingKind.Agent, IReadOnlyList<string>? attachedPaths = null,
        string? mode = null, string? staffNote = null, string? senderUserId = null,
        string? steerId = null, bool historyRecorded = false, bool livePublished = false,
        string? senderConnectionId = null, bool steerModelReplay = false,
        long intakeTimestampMs = 0,
        // Ф1 (orchestrator-guard): задача, по которой поднимался ход-реакция на доклад —
        // едет через очередь до старта хода (NoteRunDelegation) и его конца (событие
        // turn/delegator-reaction). null — не ход-реакция.
        string? reportTaskId = null,
        // D1 (FINAL-3, дефект fc57b013): метка обсуждения ход-решения «Завести фичу» —
        // едет через очередь до точки доставки хода (QueuedMessage.DiscussionTurn).
        bool discussionTurn = false)
    {
        _store.ClaimFirstMessage(entry);
        // Тестовый барьер (ревью 2500323f, тест 15f): точка остановки ровно в окне
        // «проверка ключа пройдена, CAS ещё не сделан» — для теста гонки «оба прошли
        // Contains до любой постановки». Аргументы — чтобы тест выбрал, какой из двух
        // вызовов той же пары держать. В проде null: при null await нет.
        if (TestBarrierBeforeClaimAsync is { } testBarrier)
            await testBarrier(kind, steerId, steerModelReplay).ConfigureAwait(false);
        bool dispatchNow;
        int position;
        lock (entry.PendingLock)
        {
            if (kind == PendingKind.Agent
                && entry.Pending.Any(p => p.Kind == PendingKind.Agent && p.Text == text && p.SenderPersonaId == senderPersonaId))
                return new SendAndWaitResult.Queued(entry.Pending.Count, Duplicate: true);
            // Потолок — ДО занятия steerId: отказ постановки (QueueFull) не должен оставлять
            // ключ занятым, иначе повтор с тем же ключом молча потерял бы сообщение. Здесь
            // потолок касается только ПЕРВОЙ постановки steer-записи: случай «ключ уже занят»
            // решает вызывающий (TurnProcessHost.EnqueueOrUpgradeSteerAsync) до этого метода
            // и под своим PendingLock — для уже стоящего текста полная очередь не отказ и
            // не потеря (ревью W5-BLOCKERS, Major 1).
            if (entry.Pending.Count >= MaxPendingPerSession)
                return new SendAndWaitResult.QueueFull(MaxPendingPerSession);
            // W2-INTAKE: дедуп восстановления уточнения — CAS «проверить + занять» ровно вместе
            // с постановкой: поздний вердикт старого прогона после RemoveAt(0)/отмены/«Стоп»
            // не создаёт вторую доставку (запись реестра не снимается). Одной проверки
            // Pending.Any для этого мало — очередь к моменту повтора уже разобрана.
            // Сюда доходит только первая постановка: «ключ занят» снимает вызывающий выше.
            if (steerId is not null && !entry.ClaimedSteerIds.Add(steerId))
                return new SendAndWaitResult.Queued(entry.Pending.Count, Duplicate: true);

            entry.Pending.Add(new QueuedMessage(Guid.NewGuid().ToString("N"), text, senderPersonaId,
                senderOrigin, agentDepth, DateTime.UtcNow, silent, suppressTasksExecute, senderChatName,
                kind, attachedPaths, mode, staffNote, senderUserId, steerId, historyRecorded,
                livePublished, senderConnectionId, steerModelReplay, intakeTimestampMs,
                ReportTaskId: reportTaskId, DiscussionTurn: discussionTurn));
            position = entry.Pending.Count;

            // Защита от гонки TOCTOU: статус занятости читается БЕЗ лока выше (в SendMessageAsync/
            // SendMessageAndWaitAsync), а Add — здесь, под PendingLock. Если между чтением и Add ход
            // успел завершиться (статус упал из Working, а ResultMessage уже прошёл и его DrainNextPendingAsync
            // отработал по ЕЩЁ ПУСТОЙ очереди) — сообщение зависнет при свободном чате: триггер автодоставки
            // (по result) уже стрелял, а нового не будет. Форсируем разбор при переходе очереди 0→1: drain
            // идемпотентен (RemoveAt атомарен), повторный безопасен. Запускаем ровно один раз на переход,
            // чтобы конкурентные постановки не стимулировали несколько drain'ов. Условия НЕ срабатывания:
            // замороженная «Стоп» очередь (возобновляет только новое пользовательское сообщение) и активный
            // цикл «до готово» — между итерациями чат на мгновение свободен, но агентское сообщение должно
            // ждать конца ВСЕГО цикла (посторонний агент не сбивает координатора, решение владельца
            // 2026-09-01). User и Report — наоборот, продолжают цикл как следующая итерация / ход-реакция
            // постановщика, поэтому при живом цикле dispatchNow форсируется.
            // SteerRestore для цикла — пользовательское продолжение (W2-INTAKE) ТОЛЬКО в виде,
            // который поднимет ход модели (SteerModelReplay=true): это реплика человека,
            // недоставленная в идущий ход. Ремонтная запись (false, серверный ремонт 426c0e470)
            // цикл не форсирует: её дописка хода не поднимает, а форсированный по ней drain
            // при живом цикле взведёт маркер итерации, который нечем будет погасить, — цикл
            // встанет (дефект 001bea6d). Она ждёт конца цикла и доставляется штатным разбором
            // после стопа. Тот же состав, что у гейта ContinueWorkLoopAsync (SessionManager)
            // и у drain'а (TurnIntake.DrainNextPendingAsync): правило в одно место не сведено
            // намеренно — здесь «что форсит разбор», там «что держит директиву».
            // AgentSteerRestore (AG-4) в этом составе нет намеренно: это агентская реплика,
            // она ждёт конца ВСЕГО цикла, как Agent (решение владельца 2026-09-01).
            dispatchNow = position == 1
                && !entry.QueueFrozen
                && (entry.Info.WorkLoop is null
                    || kind is PendingKind.User or PendingKind.Report
                    || (kind == PendingKind.SteerRestore && steerModelReplay))
                && entry.Info.Status is not (SessionStatus.Working or SessionStatus.Waiting)
                // Адаптер ведёт оркестрацию хода (фолбэк) — НЕ форсируем разбор очереди: ход,
                // вернувшийся из-под оркестрации через EnqueueBypass, должен дождаться её конца
                // (OrchestrationDone в finally адаптера), иначе drain↔requeue закрутит цикл на
                // рассинхроне «статус Active, но _turn ещё активен» (инцидент 2026-08-10 П3).
                && entry.Process?.OrchestrationActive != true;
        }
        await BroadcastPendingAsync(sessionId, entry);

        // ВНЕ лока: drain сам возьмёт PendingLock и достанет entry из реестра по sessionId.
        if (dispatchNow)
            _ = Task.Run(() => _turnStarter.Value.DrainNextPendingAsync(sessionId));

        // Dispatched говорит вызывающему, что доставка уже форсирована: прерывать ход после
        // такой постановки нельзя — это был бы собственный, только что запущенный ход
        return new SendAndWaitResult.Queued(position, Duplicate: false, Dispatched: dispatchNow);
    }

    // Снимок очереди для клиента и REST
    public IReadOnlyList<QueuedMessage> GetPending(string sessionId)
    {
        if (!_store.Sessions.TryGetValue(sessionId, out var entry)) return [];
        lock (entry.PendingLock) return entry.Pending.ToList();
    }

    // Убрать поставленное (queued) сообщение по тексту — для служебных отправок (записка-передача),
    // которые не должны отработать отдельным ходом, если чат занялся между проверкой занятости и
    // отправкой. true, если что-то убрано.
    public bool RemovePendingByText(string sessionId, string text)
    {
        if (!_store.Sessions.TryGetValue(sessionId, out var entry)) return false;
        lock (entry.PendingLock)
        {
            var idx = entry.Pending.FindIndex(p => p.Text == text);
            if (idx < 0) return false;
            entry.Pending.RemoveAt(idx);
            return true;
        }
    }

    // Клиенту уходят только видимые элементы: silent — ход-реакция на доклад, чей текст
    // уже лежит в ленте отдельной репликой, призрак дублировал бы её служебным промптом.
    // Kind/AttachedPaths/Mode — только для пользовательских (карточка-призрак и композер).
    internal Task BroadcastPendingAsync(string sessionId, SessionEntry entry) =>
        _store.BroadcastSessionMessageAsync(sessionId, new PendingMessagesMessage(VisiblePending(entry)));

    // Ждущие устройство идут впереди обычной очереди: они пришли раньше и уйдут в работу
    // первыми (ReleaseDeviceWaitAsync ставит их в голову Pending). Preemptable у них не
    // вычисляется: запись лежит вне Pending, перебой по id её не найдёт (already_delivered),
    // поэтому в DTO остаётся false.
    internal static IReadOnlyList<PendingMessageDto> VisiblePending(SessionEntry entry)
    {
        lock (entry.PendingLock)
            return [
                .. (entry.Info.DeviceWaitQueue ?? []).Select(m => new PendingMessageDto(
                    m.Id, m.Text, m.SenderPersonaId, m.SenderOrigin, m.QueuedAt, m.SenderChatName,
                    m.Route == DeviceWaitMessage.RouteUser ? "user" : "agent",
                    m.AttachedPaths, m.Route == DeviceWaitMessage.RouteUser ? m.Mode : null,
                    WaitingForDevice: true,
                    SenderUserId: m.Route == DeviceWaitMessage.RouteUser ? m.SenderUserId : null)),
                // SteerRestore человеку — его же реплика (W2-INTAKE): kind="user" и его поля;
                // AgentSteerRestore (AG-4) — реплика агента: обычная агентская карточка
                // (имена отправителя через те же поля); SteerId/HistoryRecorded/LivePublished/
                // SenderConnectionId наружу не едут — это серверные ключи идемпотентности и
                // флаги replay. Preemptable — допуск к перебою по id: читается с записи
                // (QueuedMessage.Preemptable), той же точки правды, что и PreemptForPending.
                .. entry.Pending.Where(p => !p.Silent).Select(p => new PendingMessageDto(
                    p.Id, p.Text, p.SenderPersonaId, p.SenderOrigin, p.EnqueuedAt, p.SenderChatName,
                    p.Kind is PendingKind.User or PendingKind.SteerRestore ? "user" : "agent",
                    p.AttachedPaths, p.Kind is PendingKind.User or PendingKind.SteerRestore ? p.Mode : null,
                    SenderUserId: p.Kind is PendingKind.User or PendingKind.SteerRestore ? p.SenderUserId : null,
                    Preemptable: p.Preemptable)),
            ];
    }

    // Есть ли в очереди сообщение, продолжающее цикл. User — следующая итерация цикла;
    // Report — доклад исполнителя, требующий хода-реакции постановщика (тоже будит цикл,
    // иначе цикл висит в фазе waiting без движения). Посторонние Agent-сообщения не в счёт:
    // при активном цикле они ждут его конца (решение владельца 2026-09-01). Опирается на
    // гейт drain по result в OnMessageAsync — без такого сообщения цикл сам поднимет
    // ContinueWorkLoopAsync по своему LoopTurnInFlight-маркеру.
    internal static bool HasContinuingPending(SessionEntry entry)
    {
        lock (entry.PendingLock)
            // SteerRestore — тоже пользовательское продолжение (W2-INTAKE), но только в виде,
            // который поднимет ход модели (SteerModelReplay=true): его result погасит маркер
            // итерации. Ремонтная запись (false) доставляется без хода (RepairSteerAsync) —
            // в счёт продолжений она пустила бы по result разбор, который при живом цикле
            // извлёк бы её и взвёл маркер, нечем не гасимый: цикл встал бы (дефект 001bea6d).
            // Тот же состав, что у гейта ContinueWorkLoopAsync и у drain'а (TurnIntake).
            // AgentSteerRestore (AG-4) — агентская реплика: продолжением цикла не считается,
            // как Agent.
            return entry.Pending.Any(p => p.Kind is PendingKind.User or PendingKind.Report
                || p is { Kind: PendingKind.SteerRestore, SteerModelReplay: true });
    }

    internal static bool HasPending(SessionEntry entry)
    {
        lock (entry.PendingLock)
            return entry.Pending.Count > 0;
    }

    // Снимок для replay при JoinSession (без служебных)
    public IReadOnlyList<PendingMessageDto> GetVisiblePending(string sessionId) =>
        _store.Sessions.TryGetValue(sessionId, out var entry) ? VisiblePending(entry) : [];

    // Новый снимок отложенного сообщения с переписанными по карте путями вложений; null —
    // менять нечего. Чужие пути (не входящие в перенос) и порядок списка сохраняются как были:
    // record неизменяем, поэтому замена — копия через with, а не правка на месте.
    internal static QueuedMessage? MapQueuedAttachedPaths(QueuedMessage q, IReadOnlyDictionary<string, string> map)
    {
        if (q.AttachedPaths is not { Count: > 0 } paths) return null;
        var changed = false;
        var next = new List<string>(paths.Count);
        foreach (var p in paths)
        {
            if (map.TryGetValue(p, out var to)) { next.Add(to); changed = true; }
            else next.Add(p);
        }
        return changed ? q with { AttachedPaths = next } : null;
    }
}
