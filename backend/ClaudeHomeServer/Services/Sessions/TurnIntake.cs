using System.Collections.Concurrent;
using ClaudeHomeServer.Core.Telemetry;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Prompts;
using Microsoft.AspNetCore.SignalR;

namespace ClaudeHomeServer.Services.Sessions;

// Ядро приёма хода (S3-7, docs/research/session-manager-split-2026-11.md, аддендум Александра
// к §1/§2/§3): ход в сессии запускает только этот класс. Цикл «до готово» и добивание сабагента
// ход не стартуют сами — просят его у ядра через TrySubmitContinuationAsync; последняя проверка
// остановки перед сабмитом живёт здесь, а не у просящего: ранняя отсечка просящего слишком
// рання (Stop между ней и сабмитом уронил бы директиву в умирающий адаптер). Проверка сделана
// без блокировки: окно между ней и сабмитом не закрыто; практический риск ничтожен — писатель
// флага один (BeginShutdown, зовётся один раз при остановке приложения).
//
// Очередь pending, захват слота «сессия занята», пин разбора и флаг Stopping — одна атомарная
// операция этого класса: dequeue и пин под тем же замком entry.PendingLock; второй точки правды
// о том, что закреплено за ходом, не заводится. Пин из drain здесь же: вынести его в продолжение
// или в хелпер — значит открыть окно, где два drain'а закрепляют разное.
//
// Тела перенесены дословно из SessionManager (фасад переадресует прежними сигнатурами,
// переходный режим S3-0 §4). Зависимостей ровно десять (правило 2 сторожа формы ядра):
// store, personaLayer, queue, processHost, completion, settings, naming, voice,
// Lazy<ITeamNotifier>, config. Два уточнения против списка плана — зафиксированы в отчёте
// задачи S3-7:
// — «history» заменена «personaLayer»: телу BuildCliTurnText нужен BuildOmcRoleHint (блок Omc
//   вынесен в PersonaLayerBuilder, e4a4cf13b), а EnsureAccumulator просится хосту процесса
//   (он держит контекст запуска хода), прямой зависимости от роли истории у ядра нет;
// — вызов цикла (пустая очередь при активном цикле — «цикл продолжит работу директивой») — не
//   параметр конструктора, а переходный хук OnLoopContinueRequested: ядро не знает тело цикла
//   (оно на фасаде до шага 2), и лимит десяти не поднимается ради шва, живущего до выноса
//   TurnContinuation.
// Класс public только по той же причине, что и другие роли параметра публичного конструктора
// фасада (CS0051: менее доступный тип в параметре доступного конструктора); конструктор —
// internal, его зовут только AddSessionCore и запасная сборка фасада. Наружу ядро торчит
// швами ITurnStarter и Team.ITeamTurnIntake, свои члены (Stopping, TrySubmitContinuation,
// хук цикла) — только внутри сборки.
public sealed class TurnIntake : ITurnStarter, Team.ITeamTurnIntake
{
    private readonly SessionStore _store;
    private readonly PersonaLayerBuilder _persona;
    private readonly PendingQueueService _pending;
    private readonly TurnProcessHost _process;
    private readonly TurnCompletion _completion;
    private readonly ChatSettings _settings;
    private readonly ChatNaming _naming;
    private readonly LocalVoiceTurn _voice;
    private readonly Lazy<Team.ITeamNotifier> _teamNotifier;
    private readonly IConfiguration _config;
    private readonly ILogger<TurnIntake> _log;

    internal TurnIntake(SessionStore store, PersonaLayerBuilder personaLayer,
        PendingQueueService pending, TurnProcessHost process, TurnCompletion completion,
        ChatSettings settings, ChatNaming naming, LocalVoiceTurn voice,
        Lazy<Team.ITeamNotifier> teamNotifier, IConfiguration config, ILogger<TurnIntake> log)
    {
        _store = store;
        _persona = personaLayer;
        _pending = pending;
        _process = process;
        _completion = completion;
        _settings = settings;
        _naming = naming;
        _voice = voice;
        _teamNotifier = teamNotifier;
        _config = config;
        _log = log;
    }

    private ConcurrentDictionary<string, SessionEntry> _sessions => _store.Sessions;
    private static bool HasPending(SessionEntry entry) => PendingQueueService.HasPending(entry);

    // Признак штатной остановки (ADR-033): писатель ровно один — BeginShutdown (его зовёт
    // «Стоп» приложения SessionManager.KillAllProcesses ДО гашения адаптеров); писателя,
    // который бы его снимал, в коде нет — флаг живёт до конца процесса (семантика зафиксирована
    // тестом SessionManagerShutdownTests ДО переноса). Тела ядра читают своё поле;
    // TurnCompletion и цикл фасада — через IsStopping, только как раннюю отсечку:
    // решающая проверка — внутри TrySubmitContinuationAsync.
    internal volatile bool Stopping;

    internal void BeginShutdown() => Stopping = true;

    bool ITurnStarter.IsStopping => Stopping;

    // Старт нового хода в сессии (любой источник: человек, очередь, авто-хор). Вешает
    // TaskExecutionService через property фасада (тот переадресует в это поле). Сбой хука
    // ход не роняет. null — хук не задан (тесты без стора задач).
    internal Func<string, Task>? TurnStarting { get; set; }

    // Текст пользовательского сообщения (ввод в чат) — для push-источников автоматизаций
    // (детекция @упоминаний персон). Вызывается из SendDirectAsync после записи в Accumulator;
    // fire-and-forget, ошибки наблюдателя не роняют ход. Фасад переадресует подписку в это
    // событие (внешний подписчик PersonaAutomationService не меняется).
    internal event Func<Session, string, string?, Task>? OnUserMessage;

    // Переходный хук «очередь пуста, цикл активен и свободен от маркера — цикл продолжит
    // работу директивой» (S3-7): ядро регистрирует сам факт, тело цикла (SessionManager
    // до шага 2 выноса TurnContinuation) реагирует на него. Прямой зависимостью быть не может:
    // ядро не знает цикл (правило 1 сторожа), а держать его в конструкторе — поднять лимит
    // десяти ради шва, который снимается на шаге 2.
    internal Func<string, Task>? OnLoopContinueRequested;

    // Просьба продолжения о ходе (аддендум §2): единственный путь, которым цикл «до готово»
    // и добивание сабагента стартуют ход — тем же путём, что и обычный приём (системная
    // директива через SendDirectAsync), и с решающей проверкой остановки здесь. false —
    // хода нет (стоп); вызывающий обязан снять свой маркер итерации, иначе цикл зависнет
    // на мёртвой итерации.
    internal async Task<bool> TrySubmitContinuationAsync(string sessionId, string text,
        DeliveryCause cause = DeliveryCause.Unknown)
    {
        // Последняя проверка перед отправкой: ранняя отсечка вызывающего была вне ядра,
        // Stop мог прийти между ней и этим местом. Проверка без блокировки: окно между ней
        // и SendDirectAsync остаётся — риск ничтожен: писатель флага один (BeginShutdown).
        if (Stopping) return false;
        if (!_sessions.TryGetValue(sessionId, out var entry)) return false;
        await SendDirectAsync(sessionId, entry, text, [], mode: null, systemDirective: true, auto: false,
            senderPersonaId: null, suppressTasksExecute: false, senderOrigin: null, cause: cause);
        return true;
    }

    // Приём сообщения от пользователя (Hub SendMessage) и серверных отправок (авто-ходы).
    // Пользовательское сообщение в занятом чате встаёт в видимую серверную очередь
    // (pending_messages) и ЖДЁТ штатного конца хода — доставку разбирает drain по result.
    // Идущий ход при этом НЕ убивается (поведение claude CLI: отправка ≠ остановка): kill
    // посреди хода выбрасывал сделанную работу и оплаченные токены, оставлял tool_use без
    // tool_result в транскрипте и рваные правки в проекте, а пользователь в 9 случаях из 10
    // дописывает уточнение, а не просит остановиться. Для «перебить сейчас» есть явные
    // действия: кнопка «Стоп» и PreemptForPending (кнопка на карточке очереди).
    // Возвращаемый исход (Started/Queued) говорит клиенту, рисовать ли оптимистичный баллон.
    public Task<SendUserOutcome> SendMessageAsync(string sessionId, string text, IReadOnlyList<string> attachedPaths, string? mode = null, bool systemDirective = false, bool auto = false, string? senderPersonaId = null, bool suppressTasksExecute = false, string? senderOrigin = null, string? senderConnectionId = null, string? staffNote = null, DeliveryCause cause = DeliveryCause.Unknown, int agentDepth = 0, string? senderUserId = null, bool allowMidTurnSteering = false)
        => SendMessageCoreAsync(sessionId, text, attachedPaths, mode, systemDirective, auto, senderPersonaId, suppressTasksExecute,
            senderOrigin, senderChatName: null, senderConnectionId, staffNote, cause, agentDepth, senderUserId, queuedShown: false,
            allowMidTurnSteering: allowMidTurnSteering);


    // Реализация шва ITurnStarter (очередь при постановке, PendingQueueService): сигнатура шва
    // без значений по умолчанию (оговорка в SessionCoreSeams) и без allowMidTurnSteering —
    // mid-turn решается только ручному вводу хаба, очередь и прочие пути шва сохраняют
    // прежнюю семантику (таблица путей разреза 19ca5ac6). Делегирование подставляет false.
    Task<SendUserOutcome> ITurnStarter.SendMessageAsync(string sessionId, string text,
        IReadOnlyList<string> attachedPaths, string? mode, bool systemDirective, bool auto,
        string? senderPersonaId, bool suppressTasksExecute, string? senderOrigin,
        string? senderConnectionId, string? staffNote, DeliveryCause cause,
        int agentDepth, string? senderUserId)
        => SendMessageAsync(sessionId, text, attachedPaths, mode, systemDirective, auto,
            senderPersonaId, suppressTasksExecute, senderOrigin, senderConnectionId, staffNote,
            cause, agentDepth, senderUserId);

    // queuedShown — доставка из очереди уже показала «В очереди»: выходы без старта хода обязаны её закрыть.
    // allowMidTurnSteering — вердикт флага владельца, посчитанный хабом (W1-FLAG): ядро его ещё не
    // читает (его читает приём W2-INTAKE), поведение не меняется; параметр доезжает заранее,
    // чтобы W2-INTAKE не менял сигнатуру всей цепочки.
    private async Task<SendUserOutcome> SendMessageCoreAsync(string sessionId, string text, IReadOnlyList<string> attachedPaths, string? mode, bool systemDirective, bool auto, string? senderPersonaId, bool suppressTasksExecute, string? senderOrigin, string? senderChatName, string? senderConnectionId, string? staffNote, DeliveryCause cause, int agentDepth, string? senderUserId, bool queuedShown, bool allowMidTurnSteering = false,
        // Ф1 (orchestrator-guard): задача и момент постановки хода-реакции на доклад задачи
        // фичи — доезжают до старта хода (NoteRunDelegation) для публикации события
        // turn/delegator-reaction на его конце. null — не ход-реакция.
        string? reportTaskId = null, DateTime reportWindowStart = default,
        // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
        // метка обсуждения доезжает до точки доставки хода (SendDirectAsync).
        bool discussionTurn = false)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry))
            throw new InvalidOperationException("Сессия не найдена");

        _store.ClaimFirstMessage(entry);

        if (!auto && !systemDirective)
        {
            // Человек написал в чат — цепочка автоотчётов оборвана: дальше это уже новый разговор,
            // и накопленная глубина не должна запрещать отчёты по нему
            entry.ReportChainDepth = 0;
            // Отметка «человек писал сюда» — по ней сортируется список проектов. Сохраняем
            // сразу: сообщение может встать в очередь, и ход с его SaveSessions будет нескоро
            entry.Info.LastUserMessageAt = DateTime.UtcNow;
            _store.SaveSessions();

            // Режим «Командная реализация» (Э5): вводная человека начинает новую итерацию —
            // бюджет с нуля. Делаем это на приёме сообщения, ДО очереди: иначе вводная,
            // постоявшая в очереди, доехала бы до координатора уже с исчерпанным потолком.
            _teamNotifier.Value.OnHumanInput(sessionId);
            // Э4/M3: ответ на карточку остановки обычным сообщением — равноправная замена
            // её кнопок (спека: «написал, что делать, координатор учёл и пошёл дальше с того
            // же места»). Стадию возвращаем ДО очереди, по тем же правилам, что решение по
            // карточке, — иначе текст человека упирался бы в гейты стадии «ждёт решения».
            await _teamNotifier.Value.OnHumanInputAsync(sessionId);

            // Занятый чат (ход в полёте) ИЛИ активный цикл «до готово»: сообщение встаёт в
            // видимую очередь (pending_messages) и ждёт конца хода — разбор по result
            // (см. drain в OnMessageAsync). Цикл при этом НЕ снимается (решение владельца
            // 2026-08-08): пользовательское сообщение само продолжит цикл как следующую
            // итерацию (между итерациями — форсирует dispatchNow, при живом ходе — по
            // прерыванию, см. ниже).
            var loopActive = entry.Info.WorkLoop is not null;
            // Снимок статуса: ниже он решает, ждать ход или прерывать, а перечитывание дало бы
            // уже статус собственной доставки (см. про Dispatched)
            var statusSnapshot = entry.Info.Status;
            var turnInFlight = statusSnapshot is SessionStatus.Working or SessionStatus.Waiting;

            // W2-INTAKE: уточнение ИДУЩЕГО хода. Единственный предикат допуска живёт здесь —
            // ДО проверки потолка, разморозки и EnqueuePendingAsync: при допуске ни одна из этих
            // ветвей не выполняется, сообщение едет в stdin живого прогона, а не в очередь.
            // Полный child-route вердикт применяется тоже ДО записи в stdin: его отказ уходит
            // прежней очередью, где drain штатно применит RefuseTurnAsync с его же текстом.
            if (allowMidTurnSteering
                && SteeringAdapterFor(entry, SteerSource.Human, auto, systemDirective, senderPersonaId,
                    agentDepth, attachedPaths, statusSnapshot, loopActive, entry.Process) is { } steerAdapter
                && await SteeringRefusalAsync(sessionId, entry, senderUserId) is null)
            {
                // Исход приёма — трёхзначный (C-D-H4B): Accepted — текст в идущем ходе (Started,
                // ни очереди, ни прерывания); Queue — адаптер отказал — прежний путь ниже
                // (потолок, разморозка, EnqueuePendingAsync); Unconfirmed — исход постановки не
                // доказан: текст НЕ ставится в очередь (если исходная доставка на самом деле
                // состоялась, очередь стала бы двойной доставкой: steer дошёл до текущего
                // прогона, а очередь — ходом следующего), исход явится пользователю Refused:
                // ни баллона, ни записи реплики в историю, нетерминальная карточка в ленте и
                // истории, причина — в лог сервера.
                // Имена человека на этой ветке гарантированно пустые (их отрезает предикат
                // допуска) — нули явные, чтобы общий приём не доставал их из воздуха.
                var intake = await TrySteerIntakeAsync(sessionId, entry, SteerSource.Human, steerAdapter, text,
                    attachedPaths, senderPersonaId: null, senderOrigin, senderChatName: null,
                    staffNote, senderUserId, agentDepth, senderConnectionId);
                if (intake == SteerIntakeResult.Accepted) return SendUserOutcome.Started;
                if (intake == SteerIntakeResult.Unconfirmed)
                {
                    // C-D-H4B-3 (блокер b2af50ef): карточка отказа обязана быть написана ДО возврата
                    // Refused — хаб-контракт «в ленте одна карточка отказа» (SessionHub.cs:303-307),
                    // иначе реплика исчезает бесследно. ФОРМА карточки — C-D4-H4B (корень вердикта
                    // 0838693c): здесь она НЕ Терминальный ErrorMessage. Человеческий путь Unconfirmed
                    // проходит при ЖИВОМ ходе (предикат допускает только Working), и прежний
                    // RefuseTurnAsync слал этот ErrorMessage в аккумулятор идущего прогона: один прогон
                    // рвался в истории на две записи (FlushAsync закрывал ход посреди стрима),
                    // entry.RunId перезаписывался (расход хода терял инициатора Human, защёлка
                    // TurnFromHuman врала), чужой терминал резолвил ожидатель свежих awaited-ходов,
                    // а карточный кадр взводил разбор очереди — тот через AwaitPreviousTurnExitAsync
                    // вызывал Interrupt живого прогона по потолку. Карточка пишется отдельным
                    // нетерминальным путём (WriteSteerUnconfirmedNoticeAsync): внеходовая заметка в
                    // историю + прямой broadcast в ленту; RunId, защёлка, LoopTurnFailed, ожидатели
                    // и разбор очереди не трогаются. Причина — тот же текст, что в агентском ответе
                    // и в логе (SteerUnconfirmedReason).
                    await WriteSteerUnconfirmedNoticeAsync(sessionId, entry);
                    return SendUserOutcome.Refused;
                }
                // Queue — падение в прежний путь (очередь) ниже по методу.
            }

            // Живой ожидатель awaited-хода агента (REST SendMessageAndWaitAsync / chats_send) —
            // такая же занятость, как идущий ход. Прежний throw «Сессия занята другим ходом»
            // доезжал до хаба общей ошибкой «An unexpected error occurred invoking 'SendMessage'»
            // (дефект 583b48ae, 26.11.2026 12:09:54), пока в чате шёл awaited-ход агента. Без этой
            // проверки хуже: в окне между взятием ожидателя (Interlocked) и ApplyStatusAsync(Working)
            // статус ещё прежний (Active/Finished) — реплика человека запустила бы ПАРАЛЛЕЛЬНЫЙ ход,
            // и result awaited-хода разрешил бы чужого ожидателя. Awaited-ход при этом НЕ прерываем:
            // прерывание отдало бы ждущему агенту огрызок (exited резолвит ожидателя тем, что успело
            // написаться). Реплика встаёт в очередь и доедет штатным drain по result/error/exited —
            // TurnCompletion снимает ожидателя ДО запуска разбора.
            var waiterAlive = Volatile.Read(ref entry.TurnWaiter) is not null;
            if (loopActive || turnInFlight || waiterAlive)
            {
                // Потолок очереди проверяем ДО побочных эффектов: разморозка очереди на отказе
                // QueueFull не откатывается, и пользователь получил бы исключение при уже
                // нарушенном состоянии. Проверка предварительная — точная (под PendingLock)
                // остаётся в EnqueuePendingAsync, конкурентная постановка между ними лишь
                // вернёт тот же отказ на шаг позже.
                // Отказ — HubException, а не InvalidOperationException: SignalR доносит до
                // клиента текстом только HubException, да ещё и с маркером «HubException: »
                // (SessionHub.cs:115-121). Обычное исключение доезжает общей ошибкой invoke
                // без причины, и фронт классифицирует такой отказ как «исход неизвестен»
                // (карточка «не подтверждено» вместо текстового возврата реплики) —
                // дефект fc21270f.
                lock (entry.PendingLock)
                {
                    if (entry.Pending.Count >= PendingQueueService.MaxPendingPerSession)
                        throw new HubException(
                            $"В очереди чата уже {PendingQueueService.MaxPendingPerSession} сообщений — дождитесь, пока она разберётся");
                }

                // Пользователь возобновил разговор — заморозка «Стоп» снимается ДО постановки,
                // иначе форсаж dispatchNow и разбор по концу хода упёрлись бы в QueueFrozen
                if (entry.QueueFrozen) { entry.QueueFrozen = false; _pending.PersistPending(entry); }
                var enqueued = await _pending.EnqueuePendingAsync(sessionId, entry, text, senderPersonaId, senderOrigin,
                    agentDepth: 0, kind: PendingKind.User, attachedPaths: attachedPaths, mode: mode,
                    senderUserId: senderUserId);
                if (enqueued is SendAndWaitResult.QueueFull f)
                    // Тот же отказ, что в предварительной проверке, — тот же тип и текст
                    // (см. комментарий к HubException выше): гонка не меняет контракт клиенту.
                    throw new HubException(
                        $"В очереди чата уже {f.Limit} сообщений — дождитесь, пока она разберётся");
                // Ход прерываем ТОЛЬКО там, где ожидание его конца бессмысленно:
                //  • Waiting — ход стоит на запросе разрешения/вопросе к человеку и сам не
                //    закончится никогда; текст вместо ответа на диалог означает, что отвечать
                //    на него не будут, и без прерывания сообщение висело бы в очереди вечно;
                //  • активный цикл «до готово» — сообщение человека становится следующей
                //    итерацией (решение владельца 2026-08-08), ждать конца цикла ему незачем.
                // Обычный Working не трогаем: ход доживает сам, очередь разберёт его result.
                // Занятость и статус — по снимку ДО постановки: свободный между итерациями
                // цикла чат прерывать нечего (доставку форсирует dispatchNow), а перечитывание
                // статуса ЗДЕСЬ увидело бы Working уже своего только что доставленного
                // dispatchNow'ом хода и убило бы его. Тот же ход мог быть доставлен и форсажем
                // самой постановки (Dispatched): сообщение уже в работе — прерывать нечего,
                // иначе убьём собственный ход.
                // Снимок статуса устарел, пока шла постановка: ход, стоявший на карточке
                // разрешения, мог получить ответ из другой вкладки, дойти до result, и штатный
                // drain уже унёс НАШЕ же сообщение в новый ход. Убивать его — потерять
                // доставленное (метка разбора отработает по пустой очереди). Поэтому перед
                // kill сверяемся с текущим состоянием: ждущий ход всё ещё ждёт, а очередь
                // ещё не разобрана. Для цикла «до готово» такой сверки нет — там прерывание
                // не привязано к Waiting и ход в любом случае продолжится нашей итерацией.
                // Живого ожидателя awaited-хода агента не прерываем ни в каком статусе, включая
                // Waiting: человек может ответить на карточку, ожидатель разрешится штатно, и
                // очередь доиграется. Прерывание же вернуло бы chats_send обрубок, а реплика
                // человека всё равно ждала бы своей очереди.
                var stillPreemptable = loopActive
                    || (entry.Info.Status is SessionStatus.Waiting && HasPending(entry));
                if (!waiterAlive
                    && turnInFlight
                    && (loopActive || statusSnapshot is SessionStatus.Waiting)
                    && stillPreemptable
                    && enqueued is not SendAndWaitResult.Queued { Dispatched: true })
                {
                    PreemptTurnForQueue(sessionId, entry, "user-message (preempt хода пользователя)",
                        byUser: cause == DeliveryCause.User);
                    return SendUserOutcome.QueuedPreempted;
                }
                return SendUserOutcome.Queued;
            }

            // Чат свободен, но очередь непуста (заморожена «Стоп» либо процесс умер аварийно):
            // новое сообщение — в КОНЕЦ очереди, в работу берётся голова (FIFO: очередь
            // приоритетнее свежего сообщения), заморозка снимается — это и есть возобновление
            QueuedMessage? head = null;
            lock (entry.PendingLock)
            {
                if (entry.Pending.Count > 0)
                {
                    if (entry.QueueFrozen) { entry.QueueFrozen = false; _pending.PersistPending(entry); }
                    head = entry.Pending[0];
                    entry.Pending.RemoveAt(0);
                    // Потолок не пробивается: голова изъята до добавления
                    entry.Pending.Add(new QueuedMessage(Guid.NewGuid().ToString("N"), text, senderPersonaId,
                        senderOrigin, AgentDepth: 0, DateTime.UtcNow, Kind: PendingKind.User,
                        AttachedPaths: attachedPaths, Mode: mode, SenderUserId: senderUserId));
                }
            }
            if (head is not null)
            {
                await _pending.BroadcastPendingAsync(sessionId, entry);
                await DeliverPendingAsync(sessionId, entry, head);
                return SendUserOutcome.Queued;
            }
        }

        var refusedBeforeAccept = await SendDirectAsync(sessionId, entry, text, attachedPaths, mode, systemDirective, auto,
            senderPersonaId, suppressTasksExecute, senderOrigin, senderChatName: senderChatName, senderConnectionId: senderConnectionId, staffNote: staffNote, cause: cause, agentDepth: agentDepth,
            senderUserId: senderUserId, queuedShown: queuedShown,
            reportTaskId: reportTaskId, reportWindowStart: reportWindowStart,
            discussionTurn: discussionTurn);
        // Исход для клиента — про реплику, а не про ход: «refused» только там, где реплика не
        // дошла до live-рассылки (отказ сферы, отказ не-владельца детского чата) — её нет ни в
        // ленте, ни в истории, и оптимистичный баллон рисовать нечем. Всё, что дошло до
        // рассылки, принято: поздний отказ маршрута/лимитов и парковка DeviceWait — другой
        // исход (карточка отказа в ленте), а не «реплики нет».
        return refusedBeforeAccept ? SendUserOutcome.Refused : SendUserOutcome.Started;
    }

    // Дефект 46a86c5f: реплика, дошедшая до live-рассылки, записывается в историю ПЕРЕД неё.
    // Прежний порядок был обратным: OnUserMessage стоял в конце приёма, а пути отказа ниже
    // (вердикт детского маршрута и лимитов, EnsureProcessOrRefuse) выходили раньше записи —
    // реплика оставалась «видимой только в ленте»: хаб вернул Started (клиент нарисовал баллон),
    // карточка отказа в истории есть, самой реплики — нет, и после перезагрузки исчезает и баллон.
    // Порядок «запись → её live-копия» — тот же инвариант, что у метки доставки 4ffef4a1f:
    // live-реплика опознаётся снимком истории по одной метке; рождается она в точке приёма
    // (параметр timestamp ниже) и первым носителем становится запись.
    // Отказанный ход остаётся НЕ закрытым (RefuseTurnAsync не даёт result-закрытия: в текущий
    // прогон идут только карточка отказа и её exited): реплика держится в текущем ходе
    // аккумулятора и дойдёт до диска вместе с этим же отказом (error-flush) — отдельного
    // снимка не нужно.
    // Одна точка вызова — перед live-рассылкой. Она закрывает все пути отказа после неё.
    // До DeviceWaitGate запись не ставится: при офлайн-устройстве сообщение остаётся в
    // DeviceWaitQueue и будет доставлено повторно (ParkForDeviceAsync) — дубль. Ранние точки
    // отказа (сфера персоны, «пиши сюда только владельцу-ребёнку») записи не получают: до них
    // live-рассылки не было вовсе, а отказ автора — сознательный контракт (см. ChildTurnRefusal).
    // timestamp — метка доставки, рождённая в точке приёма (userTs в SendDirectAsync): она
    // параметр, а не опция. Здесь нет молчаливого фолбэка «время записи»: если бы запись
    // ставила себе метку сама, у live-баллона и снимка истории было бы по числу, и клиент
    // не опознал бы реплику по метке (дефект 2b9a5252) — ровно то, что держит OnAcceptedUserMessage.
    private async Task RecordAcceptedUserMessageAsync(SessionEntry entry, string text,
        IReadOnlyList<string> attachedPaths, bool systemDirective, bool auto, string? senderPersonaId,
        string? senderOrigin, string? senderChatName, string? staffNote, string? senderUserId,
        int agentDepth, long timestamp)
    {
        // Аккумулятор — до записи: его штатное место (EnsureProcessCoreAsync) на отказанных путях
        // не достигается; тот же приём, что у RefuseTurnAsync-веток выше.
        await _process.EnsureAccumulatorAsync(entry);
        entry.Accumulator!.OnAcceptedUserMessage(text, attachedPaths, timestamp, viaAgent: agentDepth >= 1,
            systemDirective: systemDirective, auto: auto, senderPersonaId: senderPersonaId,
            senderOrigin: senderOrigin, senderChatName: senderChatName, staffNote: staffNote,
            senderUserId: SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId));
    }

    // Ход, не начатый по причине отказа: ОДНА карточка отказа (error) и кадр завершения прогона
    // (exited); процесса не трогаем, статуса чата тоже (S-SRV-8, дефект d9757dfd).
    // action — метка на карточке отказа, её задаёт ТОЛЬКО точка отказа, значения различны по смыслу:
    // «change-companion» — отказ сферы персоны (personaZone.ts isZoneRefusal), фронт предлагает
    // сменить собеседника; «child-route-refusal» — отказ маршрута ребёнка (константа в ChildRoute),
    // фронт показывает ребёнку текст точки отказа как есть (без неё childFeedFilter.ts подменяет
    // любой error общей плашкой, дефект 5f7854e7); null — действия нет (отказ не-владельца детского
    // чата: собеседник урока при ребёнке остаётся, менять нечего; default на «change-companion»
    // предлагал бы смену там, где это не отказ сферы).
    // CanRetry=false: отказанный ход не повторяется тем же сообщением — «Повторить» на живой
    // карточке отправило бы предыдущую реплику вместо отклонённой (повтор упирается в тот же
    // отказ). Флаг только живой: карточка из истории его не несёт и не нужна — chatReducer
    // (.ts:233) ставит canRetry=false всем ошибкам снимка истории.
    private async Task RefuseTurnAsync(string sessionId, SessionEntry entry, string reason,
        string? action)
    {
        _log.LogWarning("Ход чата {Session} отклонён: {Reason}", sessionId, reason);
        var runId = TurnProcessHost.NextRunId(); // сквозной счётчик прогонов живёт в хосте (S3-5)
        entry.RunId = runId;
        // Отказанный прогон помечается своим id: его карточка отказа и exited — не терминал
        // хода, и обработчик сообщений по этой метке не переводит чат в Error и не рассылает
        // status_changed (см. SessionEntry.RefusedRun, TurnCompletion).
        entry.RefusedRun = runId;
        var acc = entry.Accumulator!;
        // Result-кадра здесь нет (S-SRV-9, дефект 49464d80): он завершал ход, которого не было.
        // По нему OnResultAsync клал StoredResultMessage(subtype "error") в историю, а живая
        // лента рисовала вторую правду об отказе поверх карточки: плашку «ход завершился с
        // ошибкой» с кнопкой «Повторить» (ChatItemView.tsx) и общую плашку в детской ленте
        // (childFeedFilter.ts); на нём же PersonaAutomationService (.cs:355) уведомлял владельца
        // автоматизированного чата «Новое сообщение» о ходе, которого не было. «Повторить» по
        // этому кадру отправила бы предыдущую реплику — ровно то, что CanRetry=false закрыл
        // на самой карточке.
        // ExpectResultFollows — false: следующий result не обещан; флаг читает только
        // FallbackLlmSessionAdapter (:382) на ошибках СВОЕГО прогона, ни веб-морда, ни CLI его
        // не читают вовсе.
        await _completion.OnMessageQueuedAsync(sessionId, acc, new ErrorMessage(reason, Action: action, CanRetry: false), runId);
        // exited остаётся: он закрывает прогон на сервере (метки прогона и разбор очереди по
        // нему в TurnCompletion) и доводит терминал на клиенте (открытые карточки фоновых
        // агентов). Статуса он не даёт — по метке выше; занятость клиента снимает сама карточка
        // отказа (chatReducer.ts: case 'error' → isWaiting=false), следующий ход после отказа
        // идёт обычным путём.
        await _completion.OnMessageQueuedAsync(sessionId, acc, new ExitedMessage(), runId);
    }

    // Причина карточки Unconfirmed (C-D4-H4B): внеходовая заметка того же типа, что и остальные
    // системные карточки ленты (work_loop_stopped). Значение следует прецеденту
    // steer_lost (RepairSteerAsync): server_restart/pending_expired/steer_lost уже живут вне
    // перечня limit|error|manual, фронт неизвестные причины рендерит нейтральной плашкой
    // с серверным текстом (ChatItemView.tsx, case 'work_loop_stopped' — default-ветка).
    private const string SteerUnconfirmedNoticeReason = "steer_unconfirmed";

    // C-D4-H4B (блокер 1-2, 4, вердикт 0838693c): карточка Unconfirmed — НЕТЕРМИНАЛЬНОЕ
    // явление ленты, отдельный путь, НЕ проходящий через OnErrorAsync/FlushBuffers живого
    // прогона и не закрывающий его:
    //  • история — отдельная внеходовая запись (TurnAccumulator.Append: ложится в _history,
    //    текущий ход не рвётся — прогон продолжает копить _currentTurn и закрывается своим
    //    result ровно один раз); снимок после записи карточку фиксирует на диске (переживает
    //    F5), но ход не закрывает (в отличие от FlushAsync внутри OnErrorAsync);
    //  • лента — прямой broadcast заметки: карточка видна сразу, не зависит от очереди
    //    сессии и не проходит разбором кадров живого хода;
    //  • entry.RunId/RefusedRun, защёлка TurnFromHuman, LoopTurnFailed, резолв ожидателей и
    //    разбор очереди (drain/Interrupt) НЕ трогаются: карточка не терминал ни одного прогона
    //    и не повод прерывать живой ход.
    // Порядок «сначала история, потом лента» — тот же, что у AddWorkLoopStoppedNoticeAsync и
    // принятого уточнения (F5 не должен разъезжаться с лентой).
    // П.4 направления (блокер 7 вердикта): сбой записи не возвращает исходное «реплика
    // исчезла» молча — у каждого канала свой лог, а если ни лента, ни история карточку не
    // получили, в лог идёт явная ошибка; исход для отправителя (Refused) остаётся явным
    // отказом во всех случаях.
    private async Task WriteSteerUnconfirmedNoticeAsync(string sessionId, SessionEntry entry)
    {
        _log.LogWarning("Ход чата {Session} отклонён (стеер не подтверждён): {Reason}",
            sessionId, SteerUnconfirmedReason);
        var feedOk = false;
        var historyOk = false;
        try
        {
            // Аккумулятор поднят до карточки: у живого прогона он уже есть (EnsureAccumulatorAsync
            // идемпотентна), но карточка не должна зависеть от того, успел ли прогон её поднять.
            await _process.EnsureAccumulatorAsync(entry);
            if (entry.Accumulator is { } acc)
            {
                acc.Append(new StoredWorkLoopStoppedMessage(SteerUnconfirmedNoticeReason, SteerUnconfirmedReason));
                await _process.SaveAccumulatorSnapshotAsync(entry);
                historyOk = true;
            }
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Карточка Unconfirmed ({Session}) не записана в историю", sessionId);
        }
        try
        {
            await _store.BroadcastAsync(sessionId,
                new WorkLoopStoppedMessage(SteerUnconfirmedNoticeReason, SteerUnconfirmedReason));
            feedOk = true;
        }
        catch (Exception ex)
        {
            _log.LogWarning(ex, "Карточка Unconfirmed ({Session}) не доставлена в ленту", sessionId);
        }
        if (!feedOk && !historyOk)
            _log.LogError(
                "Карточка Unconfirmed ({Session}) не попала ни в ленту, ни в историю: реплика не "
                + "доставлена, отправитель получил явный отказ — следа в чате не осталось, разбор по логам",
                sessionId);
    }

    // Подъём процесса с отказом вместо исключения из Compose (И1-бис, TurnLaunchContextFactory.cs:165):
    // true — процесс готов, ход идёт; false — приём закончился штатным отказом хода (текст в ленту,
    // процесс не тронут). До правки исключение доезжало до хаба: вызов падال «An unexpected error
    // occurred invoking 'SendMessage'», а текст, сформированный точкой отказа, в ленту не шёл —
    // ребёнок видел техтекст мёртвого CLI-процесса (дефект f974e03f, QA-4). Текст берётся из
    // исключения как есть: его формирует точка отказа по профилю — RefusedTextFor с обещанием там,
    // где отказ опубликован событием ChildModeGate, RefusedTextNoGuardians там, где события нет;
    // ядро приёма своих детских формулировок не выдумывает и обещание за точку отказа не берёт.
    // Провайдер без ключа (пустой LlmProviders:{Key}:ApiKey → Enabled=false) — тот же класс дефекта:
    // обычный InvalidOperationException хаб показывает общим сбоем, и настоящий текст «Провайдер …
    // не настроен» терялся (инцидент 2026-11-30). Ловим ТОЛЬКО свой тип, не InvalidOperationException
    // целиком — прочие сбои подъёма процесса остаются честными исключениями, модель за отказом не подменяем.
    private async Task<bool> EnsureProcessOrRefuseAsync(string sessionId, SessionEntry entry)
    {
        try { await _process.EnsureProcessAsync(sessionId, entry); return true; }
        catch (ChildRouteRefusedException ex)
        {
            await RefuseTurnAsync(sessionId, entry, ex.Message, action: ChildRoute.RefusalAction);
            return false;
        }
        catch (ProviderNotConfiguredException ex)
        {
            // Метки action нет: фронту менять ничего не предлагается — включить провайдера может
            // только админ на бое, текст точки отказа говорит сам за себя.
            await RefuseTurnAsync(sessionId, entry, ex.Message, action: null);
            return false;
        }
    }

    // Б8d (ADR-041 И9′, решение 85): ход в детском чате запускает только его владелец-ребёнок.
    // Куратор (Editor общего проекта) видит уроки штатным Read, но не пишет в них и не запускает
    // ходов; тот же отказ — у любого другого не-владельца (очередь, REST, автопродолжение).
    // Профиль — ProjectCapabilities.ChildSubjectProfile.TurnsOnlyForChildChats (Б8a), та же
    // точка, что у матрицы права и фронта; инлайновой проверки признака вне её здесь нет.
    // Детский чат — метка ChildSpace ИЛИ проект-предмет (ProjectCapabilities.IsChildSubject):
    // чат предмета без метки куратор-Editor иначе запустил бы ходом. Владелец резолвится тем же
    // ResolveOwnerId, что детским догоном ниже и меткой автора реплики: осиротший чат
    // (резолва нет) — отказ. Подача без отправителя (senderUserId = null: цикл «до готово»,
    // добивание сабагента, возобновление после рестарта) человека не представляет — не отказ.
    private string? ChildTurnRefusal(SessionEntry entry, string? senderUserId) =>
        ProjectCapabilities.ChildSubjectProfile.TurnsOnlyForChildChats
        && (entry.Info.ChildSpace is not null || _store.InChildSubjectProject(entry.Info))
        && senderUserId is not null
        && _store.ResolveOwnerId(entry.Info) != senderUserId
            ? "Ход детского чата запускает только его владелец-ребёнок"
            : null;

    // AG-3: источник уточнения. Источники различаются ровно двумя гейтами — чем занят чат
    // (живой ход без ожидателя / живой ожидатель) и что несёт подача (свои имена / имена
    // отправителя). Всё остальное в предикате общее.
    internal enum SteerSource { Human, Agent }

    // W2-INTAKE + AG-3: единственный предикат допуска уточнения идущего хода. Все условия
    // обязательны одновременно; любое false — прежний путь (очередь/прямой ход по прежним
    // правилам). За бортом для обоих источников: авто- и системные директивы, вложения,
    // Waiting, цикл «до готово», штаб, группа, локальный голос, непустая/замороженная
    // очередь и активная компакция. Потолок/разморозку/постановку в очередь вызывающий
    // делает ПОСЛЕ предиката — при допуске они не выполняются вовсе.
    // Поддержку уточнения (SupportsMidTurnInput/TranscriptOnServer) проверяет сам адаптер:
    // Unsupported/TurnEnded/WriteFailed ведут в прежнюю очередь.
    // process — снимок entry.Process, взятый вызывающим ДО всякого await: в fence и в запись
    // обязан идти один и тот же экземпляр адаптера, иначе номер страхует не тот ход.
    private ILlmSessionAdapter? SteeringAdapterFor(SessionEntry entry, SteerSource source,
        bool auto, bool systemDirective, string? senderPersonaId, int agentDepth,
        IReadOnlyList<string> attachedPaths, SessionStatus statusSnapshot, bool loopActive,
        ILlmSessionAdapter? process, bool fencedSteer = false, string? senderUserId = null)
    {
        if (auto || systemDirective) return null;
        if (attachedPaths.Count != 0) return null;
        if (statusSnapshot != SessionStatus.Working) return null;
        if (source == SteerSource.Human)
        {
            if (senderPersonaId is not null || agentDepth != 0) return null;
            // Живой ожидатель awaited-хода — та же занятость, что идущий ход (master, дефект
            // 583b48ae): уточнение в awaited-ход не идёт, реплика встаёт в очередь. Иначе
            // уточнение ушло бы в stdin awaited-хода агента, а его result разрешил бы чужого
            // ожидателя.
            if (entry.TurnWaiter is not null) return null;
        }
        else
        {
            // AG-3, доверенный агент: доверие решено вне ядра (единственный резолвер —
            // SessionMessagingService: живой callerSessionId этого владельца + флаг цели, или
            // явный deliver=steer). Здесь — только форма подачи: доверенное агентское сообщение
            // несёт имена отправителя (personaId или глубину); подача без них (директива,
            // будильник) — не доверенный агент, она не стирит. Живой ожидатель не обязателен:
            // у awaited-хода привязку держит ЕГО result, у хода без ожидателя — fence по номеру
            // хода (ниже); нового ожидателя стир не создаёт.
            if (senderPersonaId is null && agentDepth == 0) return null;
            // R1-3 + B2: у хода БЕЗ ожидателя привязку к ходу даёт только fenced-шов (номер
            // хода), и он же — единственный допуск. Открыты три пути без ожидателя: первый
            // auto-ход исполнителя (R1-3), ход исполнителя после доставки из очереди и обычный
            // интерактивный ход человека (B2). Нет fenced-адаптера — прежняя очередь.
            if (entry.TurnWaiter is null)
            {
                if (!(fencedSteer && process is ITurnFencedSteeringAdapter)) return null;
                // B2: ожидателя, который сам по себе исключал бы чужой ход, нет — право писать
                // в идущий ход проверяет гейт актора. Ход с человеческим актором дополняет
                // только его автор или владелец чата, auto/drained-ход — любой доверенный агент.
                if (!TurnActorAllowsSteer(entry, senderUserId)) return null;
            }
        }
        if (loopActive) return null;
        if (HasPending(entry)) return null;
        if (entry.QueueFrozen) return null;
        // Активна компакция только при CompactRun == RunId != 0; устаревшая метка (CompactRun != RunId)
        // ход не сворачивает. Скобки обязательны: без них CompactRun == 0 при RunId > 0 дал бы
        // «компакция активна» и запретил бы уточнение на каждом первом прогоне сессии.
        if (!(entry.CompactRun == 0 || entry.CompactRun != entry.RunId)) return null;
        if (entry.Info.TeamImplement is not null) return null;
        if (entry.Info.Participants is { Count: > 1 }) return null;
        if (_voice.ShouldRunLocalVoice(entry, auto: false, systemDirective: false, attachedPaths)) return null;
        return process;
    }

    // B2: гейт актора для уточнения хода БЕЗ ожидателя. Ожидатель awaited-хода был сам по
    // себе привязкой «чья это реплика»; у auto/drained-хода и интерактивного хода человека
    // ожидателя нет, и без этой проверки агент участника B вписался бы в ход участника A.
    // Допуск: актор хода не записан вовсе (auto-ход исполнителя, ход после доставки из очереди),
    // ИЛИ отправитель — автор идущего хода либо владелец чата (тот же IsOwnerOrTurnAuthor, что у
    // DenyTurnAuthor: неизвестный актор автором не считается, fail-closed). Владельца не резолвим —
    // отказ: проверить право нечем.
    // Р3: записанный UnknownActor — это не «актора нет»: сентинел rank 0 задуман fail-closed, а
    // GetTurnActor схлопывает его в null. Поэтому различаем по признаку записи (GetTurnActorState):
    // запись есть при пустом акторе — права даёт только ветка владельца/автора.
    private bool TurnActorAllowsSteer(SessionEntry entry, string? senderUserId)
    {
        var tenant = _store.ResolveOwnerId(entry.Info);
        if (tenant is not null && !_store.GetTurnActorState(entry.Info.Id, tenant).Recorded) return true;
        return senderUserId is not null && _store.IsOwnerOrTurnAuthor(entry.Info.Id, senderUserId);
    }

    // W2-INTAKE: полный child-route вердикт, который SendDirectAsync применяет перед стартом
    // хода (И10, ADR-041), — при уточнении он обязан сработать ДО записи в stdin. Своих текстов
    // здесь нет: их формируют те же точки отказа, а возвращённый отказ означает «прежняя
    // очередь», где drain применит штатный RefuseTurnAsync.
    private async Task<string?> SteeringRefusalAsync(string sessionId, SessionEntry entry, string? senderUserId)
    {
        // Проект вышел из сферы персоны чата — персону молча не подменяем (S3-7).
        if (_settings.ZoneRefusalForTurn(entry) is { } zone) return zone;
        // Детский чат: ход запускает только его владелец-ребёнок (Б8d, ADR-041 И9′).
        if (ChildTurnRefusal(entry, senderUserId) is { } author) return author;
        // Живой детский маршрут: тот же догон и вердикт, что у SendDirectAsync (И10).
        if (entry.Info.ChildSpace is not null && _store.ResolveOwnerId(entry.Info) is { } childOwner)
        {
            await _settings.CatchUpChildChatAsync(sessionId, childOwner);
            if (_settings.ChildTurnRefusalFor(childOwner, entry.Info) is { } route) return route;
        }
        return null;
    }

    // Исход приёма уточнения идущего хода (вызывающий → путь доставки; C-D-H4B):
    // Accepted — текст в идущем ходе (история/live дописываются приёмом, исход вызывающего —
    // Started / Steered); Queue — адаптер отказал (Unsupported/TurnEnded/WriteFailed), прежний
    // путь (очередь): состояние отказа снято, ключ ClaimedSteerIds занят; Unconfirmed — исход
    // постановки не доказан и сверка не доказывает ни сторону: ноль авто-повторов, текст НЕ
    // ставится в очередь (риск двойной доставки — постановка могла уже состояться), исход
    // явится отправителю (Refused у человека, SendAndWaitResult.Refused у агента).
    private enum SteerIntakeResult { Accepted, Queue, Unconfirmed }

    // C-D-H4B-3 (п.4 замечаний b2af50ef): единая причина Unconfirmed — её несут карточка
    // отказа человека, агентский ответ (SendAndWaitResult.Refused) и лог. Текст различает
    // ДВЕ подпричины, которые различает и адаптер (OpenCodeControl.SteerAsync): либо тег
    // ответил 404 по каналу, не сверенному с тегом, либо сервер не ответил и на саму
    // сверку. Названы обе явно: SteerOutcome.Unconfirmed — один член на обе ветки (сценарии
    // B/C двойника прибиты к нему), потребитель не знает, какая сработала, — текст не
    // вправе утверждать одну вместо другой.
    private const string SteerUnconfirmedReason =
        "Исход доставки уточнения не подтверждён: сверка не доказывает ни сторону — либо тег "
        + "ответил 404 по каналу, не сверенному с тегом, либо сервер не ответил и на саму "
        + "сверку; исходная доставка могла состояться. Текст не поставлен в очередь — авто-повтора "
        + "ноль. Повторная подача — решение отправителя.";

    // W2-INTAKE + AG-3: общий приём уточнения ИДУЩЕГО хода для обоих источников. Всё общее
    // здесь: состояние приёма под PendingLock, вердикт адаптера, запись в текущий ход с одной
    // меткой (userTs) на историю и live, завершение состояния через CompleteSteerIntakeAsync.
    // Различается только адресация live: человек уже нарисовал оптимистичный баллон на своём
    // соединении — ему идёт Except-канал; агент своей картинки в композере не рисует, его
    // реплика уходит всем, с его подписью (тот же порядок, что у прямой подачи
    // SendMessageAndWaitAsync: запись → её live-копия).
    // Исход — SteerIntakeResult (см. выше): Accepted / Queue (прежний путь) / Unconfirmed
    // (ни очереди, ни повтора — исход являет вызывающий); исключения наружу нет.
    private async Task<SteerIntakeResult> TrySteerIntakeAsync(string sessionId, SessionEntry entry,
        SteerSource source, ILlmSessionAdapter steerAdapter, string text,
        IReadOnlyList<string> attachedPaths, string? senderPersonaId, string? senderOrigin,
        string? senderChatName, string? staffNote, string? senderUserId, int agentDepth,
        string? senderConnectionId, long? fencedExpectedTurnSeq = null)
    {
        var steerId = Guid.NewGuid().ToString("N");
        // AG-4: состояние приёма несёт всю атрибуцию вызова — из него она доедет до restore,
        // repair и model replay одной и той же, какой была при приёме.
        // AG-4-REWORK (ревью 67c7e869): и источник приёма — из него restore выбирает kind:
        // инвариант «kind совпадает с источником подачи», а не с глубиной подачи.
        var state = new SteerIntakeState(steerId, text, source, senderConnectionId,
            senderPersonaId, senderOrigin, senderChatName, senderUserId, agentDepth);
        lock (entry.PendingLock) entry.SteerIntakes[steerId] = state;

        // Исход решает адаптер (контракт — исход, не исключение). Исключение из записи
        // в stdin наружу не выпускаем: для вызывающего это тот же WriteFailed, то есть
        // прежняя очередь, а не упавший вызов.
        SteerOutcome outcome;
        try
        {
            // R1-3: снимок номера хода означает fenced-путь — и только он. Старый
            // двухаргументный метод здесь не зовётся: без fence он не отличил бы чужой
            // (следующий) ход. Адаптер без fence при предъявленном номере — Unsupported,
            // то есть прежняя очередь.
            outcome = fencedExpectedTurnSeq is { } expectedTurnSeq
                ? steerAdapter is ITurnFencedSteeringAdapter fenced
                    ? await fenced.TrySteerAsync(text, steerId, expectedTurnSeq)
                    : SteerOutcome.Unsupported
                : await steerAdapter.TrySteerAsync(text, steerId);
        }
        catch (Exception ex)
        {
            // Источник в логе — не украшение: сорванный стир человека и сорванный стир агента
            // разбираются по-разному (тот же смысл, что у атрибуции DeliveryCause).
            _log.LogWarning(ex, "Уточнение хода {Session} (steer {Steer}, {Source}) сорвалось записью в stdin",
                sessionId, steerId, source);
            outcome = SteerOutcome.WriteFailed;
        }

        // Блокер C-D-H4B: исход постановки не доказан (адаптер ответил Unconfirmed — постановка
        // могла состояться, а сверка не доказывает ни сторону: 404 — не доказательство
        // «не состоялась», недоступная сверка — не доказательство «состоялась»).
        // Ноль авто-повторов: текст НЕ ставится в очередь — очередь стала бы двойной доставкой
        // (steer дошёл до текущего прогона, а очередь — ходом следующего).
        // Исход явится отправителю (вызывающий отвечает Refused); приём завершается не принятым:
        // CompleteSteerIntakeAsync(accepted: false) занимает id в ClaimedSteerIds и убирает
        // состояние из реестра — поздний restore видит состояние пустым и отсекается CAS-ом
        // занятых ключей (TurnProcessHost.EnqueueOrUpgradeSteerAsync: ClaimedSteerIds.Contains
        // → true, без второй доставки), поздний вердикт вторую доставку не создаст. Ветка
        // «restore по Failed возвращает false» (RestoreSteerCoreAsync) срабатывает только на
        // restore, пришедшем ДО завершения приёма (ожидание Completed → Failed:true → false).
        if (outcome == SteerOutcome.Unconfirmed)
        {
            // C-D-H4B-3 (п.4 замечаний b2af50ef): лог различает ДВЕ подпричины недоказанной
            // сверки так же, как их различает адаптер (OpenCodeControl.SteerAsync): 404 по
            // непроверенному каналу либо недоступная сверка. Названы обе — исход отвечает
            // один член Unconfirmed, какая сработала, потребителю не известно (см.
            // SteerUnconfirmedReason: тот же текст у карточки и агентского ответа).
            _log.LogWarning(
                "Уточнение хода {Session} (steer {Steer}, {Source}): исход постановки не доказан — "
                + "доставка могла состояться, сверка не доказывает ни сторону (либо тег ответил 404 "
                + "по каналу, не сверенному с тегом, либо сервер не ответил и на саму сверку); "
                + "текст не ставится в очередь, исход явится отправителю",
                sessionId, steerId, source);
            // C-D-H4B-3 (п.3 замечаний b2af50ef): попытка с неподтверждённым исходом
            // учитывается — иначе «никуда не доставлено» неотличимо от «попытки не было».
            ServerMetrics.RecordMidTurnSteer(ServerMetrics.MidTurnSteerOutcome.Unconfirmed);
            await _process.CompleteSteerIntakeAsync(sessionId, entry, steerId,
                recorded: false, livePublished: false, accepted: false);
            return SteerIntakeResult.Unconfirmed;
        }

        if (outcome != SteerOutcome.Accepted)
        {
            // Адаптер отказал (Unsupported/TurnEnded/WriteFailed) — прежний путь: приём
            // не принят, а сообщение уходит в очередь ниже как обычное.
            // W4-DOCS: fallback_queue — именно сорвавшаяся попытка (TrySteerAsync был).
            // Обычная очередь без попытки не считается: на том пути этот вызов не стоит
            // вовсе (разрез 19ca5ac6 п. 9).
            ServerMetrics.RecordMidTurnSteer(ServerMetrics.MidTurnSteerOutcome.FallbackQueue);
            await _process.CompleteSteerIntakeAsync(sessionId, entry, steerId,
                recorded: false, livePublished: false, accepted: false);
            return SteerIntakeResult.Queue;
        }

        // W4-DOCS: accepted — исход попытки: текст принят адаптером. Это НЕ запись
        // в продуктовую историю (её пишет следующий блок) — метрика считает принятие.
        ServerMetrics.RecordMidTurnSteer(ServerMetrics.MidTurnSteerOutcome.Accepted);
        // Accepted — это ТОЛЬКО запись JSON в stdin: продуктовой истории ещё нет,
        // её пишем здесь и ждём снимок. Restore этого steerId узнает recorded=true
        // лишь после того, как история легла на диск. LivePublished — только после
        // успешного await рассылки: упавшая попытка доставкой не считается, и
        // replay допублит live сам (W3-REGRESS, разделение флагов).
        var userTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        // W6-REPAIR (дефект 51114522): метка приёма переживает приём в состоянии —
        // из него она попадёт в QueuedMessage и дописывающая доставка несёт ровно
        // её: при записанной истории новая метка баллона разъехалась бы с историей.
        lock (entry.PendingLock) state.UserTs = userTs;
        var recorded = false;
        var livePublished = false;
        try
        {
            recorded = await RecordSteerUserMessageAsync(entry, text, attachedPaths, senderPersonaId,
                senderOrigin, senderChatName, staffNote, senderUserId, agentDepth, userTs);
            if (recorded)
            {
                // Live-баллон — после записи: F5 не должен разъехаться с лентой.
                // Адресация — по источнику: человеку Except его соединения (отправитель уже
                // нарисовал баллон), агенту — всем и с его подписью (S-SRV-5: имя чата-
                // отправителя в записи и в live, как у прямой подачи).
                var userMsg = new UserMessageMessage(text,
                    attachedPaths.Count > 0 ? attachedPaths : null, senderPersonaId,
                    Auto: false, senderOrigin, StaffNote: staffNote, Timestamp: userTs,
                    SenderChatName: senderChatName,
                    SenderUserId: SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId));
                if (senderConnectionId is not null)
                    await _store.BroadcastExceptAsync(sessionId, senderConnectionId, userMsg);
                else
                    await _store.BroadcastAsync(sessionId, userMsg);
                livePublished = true;
                // Push-источники автоматизаций — то же событие, что у обычного хода,
                // и только после реально доставленного live: при сорванной рассылке
                // наблюдателя допишет replay, ровно один раз.
                if (OnUserMessage is { } observers)
                    _ = Task.Run(async () =>
                    {
                        try { await observers(entry.Info, text, senderPersonaId); }
                        catch (Exception ex)
                        {
                            Console.Error.WriteLine($"[SessionManager] Ошибка OnUserMessage ({sessionId}): {ex.Message}");
                        }
                    });
            }
        }
        catch (Exception ex)
        {
            // Рассылка/запись сорвалась — приём всё равно завершаем записью без истории:
            // ход уже получил текст, а restore допишет недостающее по флагам.
            _log.LogWarning(ex, "Приём уточнения хода {Session} (steer {Steer}, {Source}) упал после Accepted",
                sessionId, steerId, source);
        }
        finally
        {
            entry.Info.LastMessage = ChatPreview(text);
            await _process.CompleteSteerIntakeAsync(sessionId, entry, steerId,
                recorded: recorded, livePublished: livePublished, accepted: true);
        }
        return SteerIntakeResult.Accepted;
    }

    // W2-INTAKE: запись принятого уточнения в историю текущего хода. Accepted значит «строка
    // ушла в stdin», а продуктовой истории ещё нет — её пишет эта точка тем же путём, что
    // обычный ход: аккумулятор поднимает TurnProcessHost, реплика идёт в текущий ход (НЕ
    // отдельная долговечная запись), снимок ждём — только после него restore этого steerId
    // вправе узнать recorded=true. false — запись не удалась: replay запишет её сам.
    // userTs (W6-TIMESTAMP) — метка приёма, снятая один раз в приёме: одна метка обязана
    // оказаться и в истории, и в live-баллоне (UserMessageMessage.Timestamp) — иначе F5
    // показал бы у уточнения другую метку, чем живая лента.
    // AG-3: senderPersonaId — имя источника записи (для человека приём его не имеет, для
    // доверенного агента — его персона: история и live должны нести одно и то же).
    // AG-4: та же атрибуция, что у live-баллона приёма: senderChatName, viaAgent и автор
    // (HumanAuthorOf) по той же глубине, что у обычной записи (RecordAcceptedUserMessageAsync)
    // — запись и баллон одной реплики не различаются по источнику.
    private async Task<bool> RecordSteerUserMessageAsync(SessionEntry entry, string text,
        IReadOnlyList<string> attachedPaths, string? senderPersonaId, string? senderOrigin,
        string? senderChatName, string? staffNote, string? senderUserId, int agentDepth, long userTs)
    {
        StoredUserMessage? stored = null;
        try
        {
            await _process.EnsureAccumulatorAsync(entry);
            if (entry.Accumulator is not { } acc) return false;
            stored = acc.OnAcceptedUserMessage(text, attachedPaths, userTs, viaAgent: agentDepth >= 1,
                senderPersonaId: senderPersonaId, senderOrigin: senderOrigin,
                senderChatName: senderChatName, staffNote: staffNote,
                senderUserId: SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId));
            await _process.SaveAccumulatorSnapshotAsync(entry);
            return true;
        }
        catch (Exception ex)
        {
            // Снимок не записан — реплику из памяти снимаем: replay при recorded=false запишет
            // её сам, и без отката история получила бы дубль.
            if (stored is not null) entry.Accumulator?.RemoveUserMessage(stored);
            _log.LogWarning(ex, "Запись уточнения в идущий ход {Session} не удалась — replay запишет его сам",
                entry.Info.Id);
            return false;
        }
    }

    // Непосредственный запуск хода в процесс (гейты очереди уже пройдены либо не требуются).
    // fromQueue — доставка пользовательского сообщения из очереди: клиент рисовал его
    // призраком, поэтому live-баллон бродкастим так же, как для сервер-инициированных отправок.
    // Возвращает «отказано до принятия реплики»: true — реплика не дошла до live-рассылки
    // (ранние точки отказа: сфера персоны, не-владелец детского чата); её нет ни в ленте, ни в
    // истории, и исход для клиента — Refused. Всё остальное — false: поздние отказы (вердикт
    // детского маршрута и лимитов, пересборка процесса) идут ПОСЛЕ live-баллона, реплика принята
    // и остаётся в переписке; парковка DeviceWait — сообщение будет доставлено повторно.
    private async Task<bool> SendDirectAsync(string sessionId, SessionEntry entry, string text,
        IReadOnlyList<string> attachedPaths, string? mode, bool systemDirective, bool auto,
        string? senderPersonaId, bool suppressTasksExecute, string? senderOrigin, string? senderChatName = null,
        string? senderConnectionId = null,
        bool fromQueue = false, string? staffNote = null, DeliveryCause cause = DeliveryCause.Unknown,
        int agentDepth = 0, string? senderUserId = null, bool queuedShown = false,
        // W2-INTAKE/W3-REGRESS: replay восстановленного уточнения (SteerRestore). Текст уходит
        // НОВЫМ обычным ходом модели; флаги разделены: historyRecorded=true пропускает только
        // запись истории, livePublished=true — только live-баллон и OnUserMessage (иначе F5 и
        // лента получили бы дубль, а недоставленное — потерялось бы). replaySenderConnectionId —
        // соединение исходного отправителя: повторный live идёт всем, КРОМЕ него.
        bool replay = false, bool historyRecorded = false, bool livePublished = false,
        string? replaySenderConnectionId = null,
        // AG-4: метка приёма (W6-REPAIR, дефект 51114522) доезжает и до replay-доставки:
        // при записанной при приёме истории новый баллон снятой на месте меткой разъехался
        // бы с ней на F5 (тот же класс дефекта, что закрыл RepairSteerAsync). 0 — записи
        // прежнего формата без метки: прежнее поведение, время самой доставки.
        long intakeTimestampMs = 0,
        // Ф1 (orchestrator-guard): задача и момент постановки хода-реакции на доклад задачи
        // фичи — едут до NoteRunDelegation: без них ход-реакция на терминале не опознаётся
        // (публикация turn/delegator-reaction невозможна).
        string? reportTaskId = null, DateTime reportWindowStart = default,
        // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
        // метка обсуждения ставится здесь же, точкой доставки: номер хода известен только ей.
        bool discussionTurn = false)
    {
        // Общая точка доставки хода: сюда идут и три входа с отметкой, и разбор очереди отложенных
        // после рестарта (DrainRestoredPendingAsync → DeliverPendingAsync), которая отметки не ставила
        _store.ClaimFirstMessage(entry);
        // Проект вышел из сферы персоны чата: ход не стартует, персону молча не подменяем
        // (S3-7: проверка опущена к владельцу зоны — ChatSettings.ZoneRefusalForTurn).
        if (_settings.ZoneRefusalForTurn(entry) is { } refusal)
        {
            // Метка сферы — единственная, где фронт предлагает «сменить собеседника»: отказ именно
            // сферы, и смена собеседника его снимает.
            await RefuseTurnAsync(sessionId, entry, refusal, action: PersonaZone.ChangeCompanionAction);
            await CloseQueuedPhaseAsync(sessionId, queuedShown);
            return true;
        }

        // Б8d (ADR-041 И9′, решение 85): ход в детском чате — только его владельца-ребёнка.
        // Аккумулятор поднимается ДО отказа: первый ход урока мог быть именно отказанным, а
        // RefuseTurnAsync пишет причину в ленту — ей нужен аккумулятор (его штатное место —
        // EnsureProcessCoreAsync, куда эта ветка не доходит).
        if (ChildTurnRefusal(entry, senderUserId) is { } childRefusal)
        {
            // Здесь реплика НЕ записывается — и это не пропущенный случай дефекта: до этой точки
            // live-рассылки ещё не было, а сам отказ — «не пиши сюда» (B8d, ADR-041 И9′): реплика
            // не-участника не входит в переписку ребёнка (КураторСообщениеВУроке в
            // ChildSubjectProjectTurnsTests.cs:193 держит именно этот контракт).
            await _process.EnsureAccumulatorAsync(entry);
            // Без метки: это не отказ сферы — собеседник урока (репетитор предмета) при ребёнке
            // остаётся, предлагать «сменить собеседника» здесь нечего (метка была по default
            // параметра — чужое предложение на чужом отказе).
            await RefuseTurnAsync(sessionId, entry, childRefusal, action: null);
            await CloseQueuedPhaseAsync(sessionId, queuedShown);
            return true;
        }

        // ДИАГНОСТИКА повторных доставок (инцидент 2026-08-10): каждая доставка хода в
        // процесс проходит через эту точку. src различает источник — hub (пользователь
        // через SignalR), auto (серверный ход: цикл/автоматизация/доклад исполнителя),
        // fromQueue (доставка пользовательского сообщения из серверной очереди pending).
        // cause — атрибуция callsite внутри auto/fromQueue (drain/WorkLoop/обход байпаса/…):
        // pinpoint'ит источник повторных доставок, прежде неразличимых при пустом origin.
        // Дубли видны как повторные строки с одинаковым/похожим text — pinpoint'ят источник.
        // Фоновая или отложенная доставка в чат локального проекта с офлайн-устройством: хода
        // не будет (канал отказал бы до старта) — сообщение ждёт устройство на самой сессии.
        // Прямой ввод человека и системные директивы цикла сюда не попадают: человек у экрана
        // и получает честный отказ хода, директива без своего цикла смысла не имеет.
        if (!systemDirective && (auto || fromQueue) && _process.DeviceWaitGate(entry) is { } deviceGate)
        {
            await _process.ParkForDeviceAsync(sessionId, entry, deviceGate, new DeviceWaitMessage(
                Guid.NewGuid().ToString("N"), text,
                fromQueue && !auto ? DeviceWaitMessage.RouteUser : DeviceWaitMessage.RouteAuto,
                DateTime.UtcNow, senderPersonaId, senderOrigin, agentDepth,
                SuppressTasksExecute: suppressTasksExecute, StaffNote: staffNote,
                AttachedPaths: attachedPaths.Count > 0 ? attachedPaths : null, Mode: mode,
                // имя едет и в парковку: ReleaseDeviceWaitAsync переносит его в очередь (TurnProcessHost.cs:340)
                SenderChatName: senderChatName,
                SenderUserId: senderUserId));
            await CloseQueuedPhaseAsync(sessionId, queuedShown);
            // Не отказ: сообщение ждёт устройство и будет доставлено (ParkForDeviceAsync) —
            // «refused» здесь отнял бы у клиента то, что всё равно придёт.
            return false;
        }

        var deliverySrc = fromQueue ? "fromQueue" : auto ? "auto" : "hub";
        var effectiveCause = cause != DeliveryCause.Unknown ? cause : !auto ? DeliveryCause.User : DeliveryCause.Unknown;
        _log.LogInformation("Доставка хода {Session}: src={Src} cause={Cause} origin={Origin} mode={Mode} text=\"{Text}\"",
            sessionId, deliverySrc, effectiveCause, senderOrigin ?? "-", mode ?? "-",
            (text.Length > 60 ? text[..60] : text).Replace('\n', ' '));

        // Ход РЕАЛЬНО стартует по сообщению человека (hub или из очереди) — обнуляем счётчик
        // auto-resume: один раз продолженный и снова оборванный чат иначе навсегда терял бы
        // авто-продолжение, даже если следующий ход запустил человек (инцидент 20.10, чат df485156).
        // Точка — после гейтов отказа/парковки (выше), т.е. ход действительно пошёл, а не встал
        // в очередь. Авто-причины (ServerRestartResume/WorkLoop/Direct/подталкивания/Unknown)
        // счётчик не трогают: защита от crash-loop цела, человекское сообщение не повторяется
        // автоматически, поэтому зациклиться обнуление не может.
        if (effectiveCause is DeliveryCause.User or DeliveryCause.QueueUser)
            entry.Info.RestartResumeAttempts = 0;

        if (TurnStarting is { } onTurnStarting)
        {
            try { await onTurnStarting(sessionId); }
            catch (Exception ex) { _log.LogWarning(ex, "Хук старта хода {Session} упал", sessionId); }
        }

        // Режим, выбранный в Composer, применяется со следующего хода: процесс claude
        // пересоздаётся в RunTurnAsync и читает --permission-mode из Info.Mode.
        // Режим «План» у провайдера без поддержки тихо игнорируем (защита от рассинхрона UI).
        if (mode is not null && Enum.TryParse<ClaudeMode>(mode, true, out var parsedMode)
            && (parsedMode != ClaudeMode.Plan || _settings.SupportsPlanMode(entry.Info.Model)))
        {
            // M1: сообщение с mode — та же точка смены режима, что и селектор (SetMode).
            // На стадиях интервью/планирования чат держится в план-режиме (SavedMode), и
            // сообщение его не сбрасывает — молча, отказ здесь стоил бы самого сообщения.
            if (entry.Info.TeamImplement is { SavedMode: not null })
                parsedMode = ClaudeMode.Plan;
            // …а режим, в котором CLI не спрашивает разрешений (acceptEdits/bypass), штабу
            // запрещён в любой точке смены — иначе CoordinatorWriteGuard молчит.
            if (entry.Info.TeamImplement is { } teamForGuard)
                parsedMode = PermissionModeGuard.GuardCompatibleMode(parsedMode, teamForGuard.CoordinatorNoCode);
            if (entry.Info.Mode != parsedMode)
            {
                entry.Info.Mode = parsedMode;
                _store.SaveSessions();
            }
        }

        // M7: помечаем инициатора хода для добавочного авто-подтверждения — ход человека
        // (не авто и не директива) является контрольной точкой, агентский — нет.
        entry.TeamTurnFromHuman = !auto && !systemDirective;

        // Человек вмешался в чат — счётчик добиваний сабагента начинается заново
        // (потолок в две попытки считается на серию подряд, а не на всю жизнь чата)
        if (!auto && !systemDirective)
        {
            entry.SubagentNudges = 0;
            entry.NudgeAgentId = null;
        }

        // Групповой чат: @упоминание участника в тексте переключает активного спикера
        // ДО пересоздания процесса — новый персона-слой применяется уже к этому ходу
        await _settings.RouteGroupSpeakerAsync(sessionId, entry, text);

        // Аккаунт чата могли исчерпать другие чаты, пока этот простаивал: перед ходом
        // тихо перевозим его на здоровую подписку пула (та же модель и эндпоинт)
        _process.TryPoolFailover(sessionId, entry);

        // Дефект 46a86c5f: запись реплики в историю — ПЕРЕД её live-баллоном. Живая реплика —
        // копия записи, а не самостоятельное событие (тот же инвариант, что у метки доставки
        // 4ffef4a1f: live-реплика опознаётся снимком истории по одной метке). Прежний порядок
        // был обратным: баллон шёл до записи, а пути отказа ниже (вердикт детского маршрута,
        // EnsureProcessOrRefuse) выходили раньше записи — реплика оставалась «видимой только в
        // ленте»: после перезагрузки её нет ни в снимке, ни в ленте, при том что карточка отказа
        // в истории есть (RefuseTurnAsync). Здесь, а не выше DeviceWaitGate: при офлайн-устройстве
        // сообщение остаётся в DeviceWaitQueue и будет доставлено повторно (ParkForDeviceAsync) —
        // запись до парковки дала бы дубль.
        // Метка доставки: ОДНО число для записи истории и её live-баллона ниже. Оно рождается
        // здесь, до обеих точек: ни запись, ни баллон сами себе время не ставят (фолбэка в
        // аккумуляторе на этом пути нет — OnAcceptedUserMessage), поэтому второй метки, по
        // которой снимок не опознал бы живую реплику, в этом пути быть не может (дефект 2b9a5252).
        // AG-4: для replay-доставки это метка ПРИЁМА, а не момент доставки — та же, что уже
        // легла в историю при приёме (см. параметр intakeTimestampMs).
        var userTs = replay && intakeTimestampMs != 0
            ? intakeTimestampMs
            : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        // Replay-ветка SteerRestore при HistoryRecorded=true запись пропускает: приём уже записал
        // реплику (W2-INTAKE), второй вызов дал бы дубль; при HistoryRecorded=false — записывается
        // этой же точкой (W3-REGRESS: replay дописывает недостающее).
        if (!(replay && historyRecorded))
            await RecordAcceptedUserMessageAsync(entry, text, attachedPaths, systemDirective, auto,
                senderPersonaId, senderOrigin, senderChatName, staffNote, senderUserId, agentDepth, userTs);

        // Live-баллон пользовательского сообщения — в session-группу, до тяжёлого старта
        // CLI-процесса. Адресация зависит от того, кто рисовал реплику оптимистично:
        //  • авто-отправка (командный ход, автоматизация, задача) и доставка из очереди
        //    (fromQueue — клиент рисовал призрак, а не баллон): клиент не добавлял её в
        //    ленту сам — рассылаем всем;
        //  • ручной ввод из хаба (senderConnectionId): отправитель уже нарисовал баллон
        //    по исходу 'started' (useSession.send), его соединение исключаем — а остальным
        //    устройствам того же чата реплику отдаём live. Раньше они не получали её вовсе
        //    и видели только ответ «в пустоту» до перезагрузки страницы;
        //  • ручной ввод без соединения (REST/сервисные вызовы): оптимистичного баллона
        //    нет ни у кого — рассылаем всем.
        // ТОЛЬКО в session-группу: клиент открытого чата состоит и в user_/project_-группе,
        // широкая рассылка дублировала сообщение в ленте (см. комментарий у внутриходовых событий).
        // Метка доставки: тот же userTs, что ушёл в запись выше (RecordAcceptedUserMessageAsync),
        // — одно число на оба. Без него live-реплика не опознаётся снимком истории и печатается
        // дважды (дефект 2b9a5252): клиент строит идентичность доставки из этого числа и сверяет
        // с ним же запись истории.
        // Replay уже доставленного уточнения баллон не повторяет: он появился при приёме
        // (W2-INTAKE). Replay НЕдоставленного — допубляет его (W3-REGRESS), и тоже исключая
        // исходного отправителя: тот уже нарисовал оптимистичный баллон по исходу Started.
        if (!systemDirective && !(replay && livePublished))
        {
            // Имя чата-отправителя — та же подпись, что на карточке очереди (PendingMessageDto):
            // стоявшее в очереди сообщение доставляется подписанным тем же именем, что и
            // ждало в очереди, — иначе «Авто: » без имени теряло ответ «кто пишет».
            var userMsg = new UserMessageMessage(text, attachedPaths.Count > 0 ? attachedPaths : null,
                senderPersonaId, auto, senderOrigin, SenderChatName: senderChatName, StaffNote: staffNote,
                Timestamp: userTs,
                SenderUserId: SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId));
            var exceptConnection = replay && replaySenderConnectionId is not null
                ? replaySenderConnectionId
                : !auto && !fromQueue && senderConnectionId is not null ? senderConnectionId : null;
            if (exceptConnection is not null)
                await _store.BroadcastExceptAsync(sessionId, exceptConnection, userMsg);
            else
                await _store.BroadcastAsync(sessionId, userMsg);
        }

        // Локальный голосовой ход (место chat-voice на «Локальная»): CLI-процесс не нужен,
        // достаточно аккумулятора истории — ответ принесёт RunLocalVoiceTurnAsync. Гейт
        // обязан быть детерминирован на протяжении всего SendDirectAsync (второй вызов
        // ниже, перед диспетчеризацией): все его входы — константы вызова плюс ручной
        // тумблер VoiceMode, между вызовами они не меняются.
        var localVoice = _voice.ShouldRunLocalVoice(entry, auto, systemDirective, attachedPaths);
        if (localVoice)
            await _process.EnsureAccumulatorAsync(entry);
        else
        {
            // Догон перезакрепления детского чата ДО EnsureProcessAsync и снаружи его EnsureLock
            if (entry.Info.ChildSpace is not null && _store.ResolveOwnerId(entry.Info) is { } childOwner)
            {
                await _settings.CatchUpChildChatAsync(sessionId, childOwner);
                // И10 (дефект a771ca12): вердикт маршрута и лимитов — на каждом ходу, до процесса.
                // При живом процессе EnsureProcessCoreAsync выходит на entry.Process is not null
                // (TurnProcessHost.cs:189) и Compose не зовётся вовсе: без этой точки ни И1-бис, ни И3
                // не спрашивались ни на одном ходу живого чата — ход шёл на закреплённых полях, для
                // И3 — ещё и вне окна/сверх лимита. На живом маршруте вердикт null: правка ничего
                // не ломает; процесс ради проверки ни поднимается, ни роняется — на живом
                // маршруте тот же мокадтер остаётся на своём месте (ЖивойМаршрутЖивойПроцесс).
                // Текст — из точки отказа (там же, где и публикация уведомления), ядро приёма
                // детских формулировок не выдумывает.
                if (_settings.ChildTurnRefusalFor(childOwner, entry.Info) is { } routeRefusal)
                {
                    // Аккумулятор — до отказа: RefuseTurnAsync пишет причину в ленту (тот же приём,
                    // что веткой выше: его штатное место — EnsureProcessCoreAsync, куда не дошли)
                    await _process.EnsureAccumulatorAsync(entry);
                    await RefuseTurnAsync(sessionId, entry, routeRefusal, action: ChildRoute.RefusalAction);
                    await CloseQueuedPhaseAsync(sessionId, queuedShown);
                    // Не «refused»: live-баллон этой реплики уже ушёл выше — отказ вердикта
                    // приходит ПОСЛЕ принятия реплики в переписку, исход остаётся «принято».
                    return false;
                }
            }
            // Х-W4-74 (дефект f974e03f): отказ живого маршрута — тот же исход приёма, что отказ
            // сферы/автора выше: текст в ленту, вызов завершён штатно, а не падает исключением.
            // Для клиента — НЕ тот же: реплика этих путей уже дошла до live-рассылки, поэтому её
            // исход «принято», а не «refused» (см. конец метода).
            // Тот же исход, что сразу выше, но на другой точке: здесь refusal даёт пересборка
            // процесса (мёртвый процесс, рестарт сервера) — до Compose доходит только на этом пути
            if (!await EnsureProcessOrRefuseAsync(sessionId, entry))
            {
                await CloseQueuedPhaseAsync(sessionId, queuedShown);
                // И здесь реплика уже принята (live-рассылка прошла выше) — не «refused».
                return false;
            }
        }

        // Авторство реплик хода: text-сообщения истории получают персону на момент хода
        // (после смены собеседника старые реплики сохраняют прежний аватар)
        entry.Accumulator?.SetPersona(entry.Info.PersonaId);

        // Авто-имя сессии по первому сообщению (Claude в --print не отдаёт title/summary).
        // Только у по-настоящему нового чата: имя ещё пустое, не залочено явным заданием
        // (вручную/MCP/ретайтл) и ход ещё НЕ запускался (ClaudeSessionId == null). Иначе после
        // рестарта сообщение-продолжение («продолжи») перетирало бы уже сложившееся название.
        // Работает и для чатов вне проекта, и для проектных сессий.
        if (string.IsNullOrWhiteSpace(entry.Info.Name) && !entry.Info.NameLocked && entry.Info.ClaudeSessionId is null)
        {
            var title = ChatNaming.MakeChatTitle(text);
            if (!string.IsNullOrEmpty(title))
            {
                entry.Info.Name = title;
                _store.SaveSessions();
                // Фоново уточняем заголовок локальной моделью (best-effort, не блокирует ход)
                _ = _naming.RefineChatTitleAsync(sessionId, text, title, _store.ResolveOwnerId(entry.Info));
            }
        }

        await _store.ApplyStatusAsync(sessionId, entry, SessionStatus.Working);

        // Реплика записана выше, до live-рассылки и до любой точки отказа (RecordAcceptedUserMessageAsync).
// Replay-ветка SteerRestore при HistoryRecorded=true запись выше пропускает (гейт стоит у верхнего вызова),
// при HistoryRecorded=false — записывается ей же. Отдельной записи здесь больше нет: с master-волны
// chat-perf запись реплики стоит наверху SendDirectAsync, до live-рассылки и до любой точки отказа.
        // Сообщение пользователя = начало нового хода в основном дереве (зеркало
        // сброса skippingWorktreeTurn в SessionChangedPaths.Extract)
        entry.TurnInWorktree = false;

        // Push-источники автоматизаций: @упоминание персоны в тексте пользователя.
        // Fire-and-forget — обработчик не должен тормозить ход (он лишь детектит и ставит в очередь).
        // Replay уже доставленного live не будит наблюдателя повторно (W3-REGRESS): он сработал
        // при приёме; при сорванной рассылке именно здесь он сработает ровно один раз.
        if (OnUserMessage is { } userMsgObservers && !(replay && livePublished))
        {
            _ = Task.Run(async () =>
            {
                try { await userMsgObservers(entry.Info, text, senderPersonaId); }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[SessionManager] Ошибка OnUserMessage ({sessionId}): {ex.Message}");
                }
            });
        }
        // Обвязки хода (OmO) дописываются только к тексту для CLI —
        // история и UI хранят исходное сообщение пользователя.
        // Снимок хода человека — для возврата в композер по «Стоп», если очередь пуста;
        // авто/агентские/директивные ходы не восстанавливаются (null)
        entry.CurrentTurnSnapshot = !auto && !systemDirective
            ? new UserTurnSnapshot(text, attachedPaths, mode)
            : null;
        // Превью чата — исходным сообщением, без обвязок BuildCliTurnText (адаптер превью
        // не выставляет: ему текст приходит уже обвязанным и повторяется на каждой попытке
        // фолбэка). Служебные директивы (цикл «до готово», добивание сабагента) превью НЕ
        // трогают вовсе: их сырой текст («[СИСТЕМНАЯ ДИРЕКТИВА — …]») человеку в списке чатов
        // не адресован (MINOR B-п.5) — в карточке остаётся то, что он видел последним.
        if (!systemDirective)
            entry.Info.LastMessage = ChatPreview(text);
        SessionStore.NoteRunDelegation(entry, agentDepth, suppressTasksExecute, fromHuman: !auto && !systemDirective,
            reportTaskId: reportTaskId, reportWindowStart: reportWindowStart);
        var humanTurn = !auto && !systemDirective && agentDepth == 0 && !suppressTasksExecute;
        _store.NoteTurnActor(entry, senderUserId, humanTurn);
        Volatile.Write(ref entry.TurnFromHuman, humanTurn ? 1 : 0);
        // Факт «человек ответил» на шину (FS-E3a): по нему подписчик снимает ожидание человека
        // в задачах. Fire-and-forget по контракту Notification: наблюдатель не держит ход, его
        // падение гасит шина. Признак ровно тот же, что у актора и защёлки траты выше: агентская,
        // авто- и директивная подача — не ответ человека. Ключи — из хода (Owner — резолв сессии,
        // не «текущий пользователь»). Номер хода — ближайший будущий: SubmitTurn присвоит его
        // этой подаче (контракт события); у локального голосового хода CLI-прогона нет — 0.
        if (humanTurn)
        {
            var acceptedTurnSeq = localVoice ? 0 : (int)entry.Process!.SubmittedTurnSeq + 1;
            _ = _process.TurnEvents?.PublishAsync(new Turn.HumanMessageAccepted(
                new Turn.TurnContext(sessionId, _store.ResolveOwnerId(entry.Info),
                    acceptedTurnSeq, agentDepth, entry.Info.ProjectId)));
            // D1 (ADR-043 §1.6): исход обсуждения — пометить ход как ход обсуждающей механики.
            // Текст и номер хода доступны только здесь (на доставке); на конце хода остаётся
            // один ответ координатора. Хук синхронный и дешёвый (запись в словарь флагов),
            // зовётся до старта хода — к концу хода метка гарантированно на месте.
            _teamNotifier.Value.OnHumanTurnAccepted(sessionId, acceptedTurnSeq, text);
        }
        // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
        // метка обсуждения ставится здесь же, точкой доставки: номер хода известен только ей.
        // На своём конце ход пройдёт разбор исхода: фича не запущена — карточка
        // DiscussionOutcome поднимется снова (критерий c2: обсуждение не кончается тихо).
        else if (discussionTurn && !localVoice)
            _teamNotifier.Value.MarkDiscussionTurn(sessionId, (int)entry.Process!.SubmittedTurnSeq + 1);
        // Диспетчеризация: локальный голосовой ход идёт мимо CLI (fire-and-forget — как
        // CLI-ветка, где SendMessageAsync лишь ставит ход в процесс; ответ приходит
        // событиями через OnMessageAsync). Реплика уже в аккумуляторе: её записал в начале
        // приёма RecordAcceptedUserMessageAsync — до live-баллона и до этого места.
        if (localVoice)
        {
            // Отметка активности: у CLI-ветки её ставит адаптер (SendMessageAsync), а
            // локальный ход идёт мимо него — без явной записи архивный чат остался бы в
            // архиве (ApplyStatusAsync его больше не двигает)
            entry.Info.UpdatedAt = DateTime.UtcNow;
            _ = Task.Run(async () =>
            {
                try { await _voice.RunLocalVoiceTurnAsync(sessionId, entry); }
                catch (Exception ex)
                {
                    Console.Error.WriteLine($"[SessionManager] Локальный голосовой ход ({sessionId}): {ex.Message}");
                }
            });
        }
        else
        {
            // Голосовой ход (не-локальная ветка): модель места chat-voice по ЯВНОМУ выбору
            // админа (слот → UserModelTierResolver.ModelFor, конкретная модель → как есть).
            // «Локальная» (ветка выше), «по умолчанию» и отсутствие выбора → null: ход идёт
            // на модели чата, как раньше. Неголосовой ход override не получает (место
            // chat-voice к нему не относится), поэтому обычная модель чата не подменяется.
            var voiceModel = entry.Info.VoiceMode
                ? _voice.VoiceModelFor(_store.ResolveOwnerId(entry.Info))
                : null;
            // Блокер: override на модели ДРУГОГО провайдера ломает транскрипт — CLI стартует
            // в чужом профиле (CLAUDE_CONFIG_DIR) с --resume на транскрипт, которого там нет
            // («No conversation found» / ход без контекста). Штатный переезд провайдера идёт
            // только через MigrateProviderAsync с guard'ом, а override его обходит. Поэтому
            // override применяем, только если провайдер модели override совпадает с провайдером
            // модели чата (сравнение — через ProviderKey настроек, тот же свод, что у
            // guard'а и SetPersona; профиль локального CLI-провайдера тоже считается
            // другим). Миграцию на каждый ход НЕ
            // делаем: ход идёт на модели чата, как раньше.
            if (voiceModel is not null
                && !string.Equals(_settings.ProviderKey(voiceModel), _settings.ProviderKey(entry.Info.Model),
                    StringComparison.OrdinalIgnoreCase))
            {
                _log.LogWarning(
                    "Голосовой ход чата {SessionId}: модель места chat-voice «{VoiceModel}» (провайдер {VoiceKey}) " +
                    "не совпадает с провайдером модели чата {ChatKey} — ход идёт на модели чата, транскрипт не мигрируем",
                    sessionId, voiceModel, _settings.ProviderKey(voiceModel), _settings.ProviderKey(entry.Info.Model));
                voiceModel = null;
            }
            await entry.Process!.SendMessageAsync(BuildCliTurnText(entry, text, auto, systemDirective, senderPersonaId), attachedPaths,
                agentDepth, suppressTasksExecute: suppressTasksExecute, turnModelOverride: voiceModel);
        }
        // Ход подан в процесс: реплика дошла до live-рассылки и записана в аккумулятор —
        // исход для клиента «принято» (что дальше случится с ходом — его карточка в ленте).
        return false;
    }

    // Превью чата для карточки списка: первые 100 символов сообщения
    internal static string ChatPreview(string text) => text.Length > 100 ? text[..100] + "…" : text;

    // Сигнал модели после «Стоп» человека — общий для кнопки в чате и в трее рук
    internal const string UserStopNoteText =
        "[Ход остановлен человеком (кнопка «Стоп»). Прерванное молча не доделывай: продолжай его, " +
        "только если об этом просят ниже.]";

    // Текст хода для CLI: исходное сообщение + обвязки.
    // Протокол цикла «до готово» — пока Session.WorkLoop активен. Своей вставки ultrawork
    // больше нет: слова ultrawork/ulw ловит keyword-detector плагина oh-my-claudecode.
    internal string BuildCliTurnText(SessionEntry entry, string text, bool auto, bool systemDirective, string? senderPersonaId)
    {
        // Маркер реплики человека (шаг 1 сжатия): только на прозу человека (ShouldMarkHumanText) —
        // не на слэш-команды/скиллы (разворот скилла важнее) и не на не-человеческие ходы (auto,
        // systemDirective, реплики персон). Непосредственно перед СЫРЫМ текстом, до любой обвязки
        // ниже и до вложений (AttachmentInliner в SendMessageAsync адаптера) — N и sha
        // относятся только к тому, что человек ввёл. Магслова ниже ищем по сырому text.
        // Только в текст для CLI: история, лента и превью берут text без маркера (SendDirectAsync).
        // H2E: маркер и разбор команд — HarnessLaunchPolicy (Llm-корень), а не Claude-вертикаль:
        // текст хода нужен любому движку, прямая зависимость ядра приёма от Claude снята.
        var result = HarnessLaunchPolicy.ShouldMarkHumanText(text, auto, systemDirective, senderPersonaId)
            ? HarnessLaunchPolicy.WithHumanTextMarker(text)
            : text;

        // Слэш-команда (/compact, /скилл): всё, что приклеено ПЕРЕД ней, ломает её распознавание
        // в CLI. Префиксные пометки (обрыв фонового агента, «Стоп», сводка голосовых ходов)
        // для неё не ставим и флаги не снимаем: пометки одноразовые и по смыслу про «следующую
        // работу», поэтому уедут со следующей прозой. Суффиксы ниже ведущий «/» не трогают.
        var isSlash = HarnessLaunchPolicy.IsSlashCommand(text);

        // Обрыв фонового агента (см. NoteTruncatedBgAgent): CLI объявил его прогон
        // завершённым и отдал координатору последнюю реплику как результат. Пометка едет
        // префиксом ближайшего хода — своего хода на неё не тратим, а координатор обязан
        // знать, что итог по обрывку подводить нельзя. Одноразовая: уехала — снята.
        if (!isSlash && entry.TruncatedBgNote is { } cutBgAgent)
        {
            entry.TruncatedBgNote = null;
            result = SubagentPrompts.TruncatedBgAgent(cutBgAgent) + "\n\n" + result;
        }

        if (!isSlash && entry.UserStopNote)
        {
            entry.UserStopNote = false;
            result = UserStopNoteText + "\n\n" + result;
        }

        if (entry.Info.WorkLoop is { } loop)
        {
            // Буфер LoopTurnText здесь НЕ чистим: ход ставится в очередь, а стримящийся
            // сейчас ход ещё копит текст — очистка на постановке стирала бы его маркер.
            // Буфер потребляет и чистит ContinueWorkLoopAsync по result хода.
            // (S3-7d) Маркер взводится под PendingLock — тем же замком, что гейт разбора очереди
            // (DrainNextPendingAsync) и все остальные записи маркера: состояние маркера атомарно
            // относительно операций над очередью. На путях продолжения и drain он уже взведён
            // (:3282 / изъятие+подъём в drain) — здесь идемпотентен; на пути тика ожидания и
            // добивания сабагента это единственная точка подъёма.
            lock (entry.PendingLock) entry.LoopTurnInFlight = true;
            // Верификационный ход идёт со своей директивой — рабочий протокол не дописываем
            if (loop.Phase != "verifying")
                result += "\n\n" + OmoPrompts.WorkLoopTurn(loop.Promise);
        }

        // Режим «Командная реализация»: штаб на каждом ходу получает правило «любая работа —
        // через задачу» и свою стадию. Без напоминания координатор срезает углы и делает
        // работу сам — гард на инструменты правки его только останавливает, но не направляет.
        if (entry.Info.TeamImplement is { } team)
        {
            // C1c (I5): стадия/волна — из единого читателя через шов ITeamNotifier
            // (швы читателя принадлежат ядру сессий; здесь их нет). Шов всегда
            // сконструирован (Lazy от SessionManager), но на всякий случай — фолбэк.
            // requireRequirements (шаг 2A): флаг этапа интервью — список R1…Rn в протоколе.
            var (stage, wave, plannedWaves) = _teamNotifier.Value.ReadTeamPromptState(entry.Info.Id);
            var requireRequirements = _teamNotifier.Value.InterviewRequiresRequirements(entry.Info.Id);
            result += "\n\n" + Team.TeamImplementPrompts.CoordinatorTurn(team, stage, wave, plannedWaves,
                requireRequirements);
        }

        // Магслова oh-my-claudecode (ultrawork, ralph, autopilot…): хук keyword-detector
        // плагина отключён вместе со всеми хуками (disableAllHooks — иначе окна консоли
        // на хосте), поэтому активируем скилл сами — дописываем инструкцию его запуска.
        if (OmcKeywordRouting.BuildKeywordHint(text) is { } keywordHint)
            result += "\n\n" + keywordHint;

        // Процессы oh-my-claudecode: советнические роли плагина замещаются
        // персонами-сабагентами с подходящей специальностью (таблица соответствий).
        // Тело — в PersonaLayerBuilder (подготовка к S3-7): это его ResolveOtherPersonas/
        // SplitConsultants, вызов через слой персоны.
        if (_persona.BuildOmcRoleHint(text, entry.Info) is { } routingHint)
            result += "\n\n" + routingHint;

        // Возврат на CLI после локальных голосовых ходов: транскрипт CLI реплик разговора
        // не знает, без сводки модель отвечала бы так, будто разговора не было. Берём
        // хвост истории (лента едина) тем же лимитом, что и разговорный контекст.
        if (!isSlash && entry.LocalTurnsSinceCli > 0 && entry.Accumulator is { } voiceAcc)
        {
            var summary = LocalVoiceTurn.BuildVoiceContextBlock(voiceAcc);
            if (!string.IsNullOrEmpty(summary))
                result = summary + "\n\n" + result;
            entry.LocalTurnsSinceCli = 0;
        }

        return result;
    }

    // Отправка сообщения с ожиданием завершения хода — REST-канал агентов (chats_send).
    // Занятая или ждущая человека сессия НЕ отвергает сообщение: оно встаёт в очередь
    // (Queued). Режим (AG-3): Preempt — обычный ход при этом прерывается, доставка сразу
    // по его концу; Queue рабочего хода НЕ прерывает (сообщение ждёт штатного result —
    // Kill процесса убил бы фоновых сабагентов внутри хода), но ход на карточке разрешения
    // (Waiting) прерывается всегда; Steer — доверенное уточнение ИДУЩЕГО хода через его
    // stdin (ни Working, ни Waiting не рвутся): принято → Steered, отказ приёма/гонка/гейт
    // → ровно одна запись в очереди без прерывания. Цикл
    // «до готово» и штаб «Командной реализации» агентское НЕ рушит: в цикле сообщение ждёт
    // конца ВСЕГО цикла (гейт разбора очереди по WorkLoop), в штабе — штатного конца хода
    // координатора. Таймаут НЕ отменяет ход: вызывающий получает Running и позже читает
    // результат через историю (chats_history).
    // allowFencedSteer (R1-2): вердикт флага цели по mid-turn-steering, посчитанный единственным
    // резолвером (SessionMessagingService) и переданный заранее. Разрешает fenced-допуск в ход
    // без ожидателя (auto-ход исполнителя, ход после доставки из очереди, интерактивный ход
    // человека); сама привязка к ходу — по номеру SubmittedTurnSeq, право — по гейту актора.
    public async Task<SendAndWaitResult> SendMessageAndWaitAsync(string sessionId, string text,
        TimeSpan timeout, int agentDepth = 0, string? senderPersonaId = null,
        string? senderOrigin = null, string? senderChatName = null,
        DeliveryMode mode = DeliveryMode.Preempt,
        bool systemDirective = false, string? senderUserId = null,
        bool allowFencedSteer = false)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry))
            throw new InvalidOperationException("Сессия не найдена");

        // Х-W4-73 (дефект 358bfe10): тот же запрет хода в детском чате, что у хаб-пути
        // (тот же ChildTurnRefusal, что вызывает SendDirectAsync), действует и здесь —
        // иначе REST-канал агентов его обходил: куратор по POST /api/sessions/{id}/messages
        // получал «202 running», а в ленте урока поднимались его реплика и session_started.
        // Место — до всякого побочного эффекта входа: до ClaimFirstMessage (отмеченный
        // «чат принял сообщение» при отказе остался бы пустым чатом с отметкой), до взятия
        // TurnWaiter, до очереди и до процесса. Отказ здесь — не запись в ленту, как у
        // хаба (там RefuseTurnAsync: отправитель смотрит в этот же чат), а ответ
        // вызывающему: в chats_send просит хода другой чат, и текст отказа принадлежит ему.
        // Проверка одна на оба пути метода — прямой запуск хода и очередь занятого чата:
        // не-владелец не должен оставлять в очереди детского чата сообщение, которое никогда
        // не станет его ходом (поздняя доставка через SendDirectAsync отказала бы её
        // молча для вызывающего: он уже получил «202 queued»).
        // Подача без отправителя (senderUserId = null — будильник сторожа, директива) —
        // не отказ: те же правила, что у хаб-пути, их держит ChildTurnRefusal.
        if (ChildTurnRefusal(entry, senderUserId) is { } childRefusal)
            return new SendAndWaitResult.Refused(childRefusal);

        _store.ClaimFirstMessage(entry);

        // Занята только при реально идущем ходе (Working) или ожидании человека (Waiting).
        // Starting у живой сессии означает лишь «создан, ход ещё не запускался»: после первого
        // хода статус идёт Working→Active/Finished и назад в Starting не возвращается (обратно
        // Starting ставит только рестарт → Orphaned). Поэтому свежесозданный чат (у него Process
        // уже присвоен в StartNewSessionAsync, но ходов не было) НЕ занят — принимаем сообщение
        // и стартуем первый ход. Гонку двух одновременных ходов ловит TurnWaiter ниже.
        var status = entry.Info.Status;
        if (status is SessionStatus.Working or SessionStatus.Waiting)
        {
            // AG-3: доверенное уточнение ИДУЩЕГО хода — ДО постановки в очереди (тот же
            // порядок, что у ручного ввода W2-INTAKE): при допуске ни очереди, ни прерывания,
            // ни нового ожидателя — текст уходит в stdin живого прогона, а результат держит
            // ЕГО ожидатель (тот же tcs, что ждал конца хода). Доверие решено вне ядра
            // (SessionMessagingService); здесь — форма подачи и живой ожидатель.
            // AG-3-REWORK (дефект 0c9b0f78, ревью 712affd1): полный child-route вердикт —
            // тот же метод, что у человеческой ветки (SteeringRefusalAsync), и в том же
            // порядке: после допуска, ДО записи в stdin. Ранний ChildTurnRefusal выше этого
            // метода (H-W4-73) гасит только детского автора; зона и живой детский маршрут
            // агентским путём миновались ровно: та же подача человека ушла бы в очередь,
            // а агентский текст шёл в stdin прогона, который этот чат всё равно не имел
            // права начинать. Отказ здесь — прежняя очередь ниже (mode==Steer не рвёт,
            // см. блок Interrupt): тот же смысл, что у человеческой ветки, где свой отказ
            // доезает до штатного RefuseTurnAsync в drain.
            // R1-3 + B2: fenced-допуск — ход БЕЗ ожидателя. Признаки обязательны все
            // одновременно: Working, отсутствие ожидателя, разрешение флага цели и fenced-адаптер.
            // Ожидателя у такого хода нет, поэтому старый предикат его не пускает: расслабление
            // действует ровно на эти пути и ровно через fence, где номер хода — единственная
            // привязка вместо ожидателя, а право писать в ход проверяет гейт актора
            // (TurnActorAllowsSteer). Awaited-ход (ожидатель есть) идёт прежним путём без fence.
            // R1-3 (доработка ревью 76bf9684): снимок адаптера и его номера хода — ДО всякого
            // await. Позднее чтение entry.Process.SubmittedTurnSeq после SteeringRefusalAsync
            // могло увидеть уже СЛЕДУЮЩИЙ ход B на том же адаптере: проверка A ещё пропускала
            // допуск, а fence получал номер B и принимал запись в B (человеческий ход) —
            // привязки к A не оставалось. Поэтому номер снимается первым, а тот же экземпляр
            // адаптера уходит и в fence, и в запись (SteeringAdapterFor получает его снимком,
            // а не перечитывает entry.Process).
            var processSnapshot = entry.Process;
            var fencedTurnSeq = processSnapshot?.SubmittedTurnSeq;
            var fencedSteer = mode == DeliveryMode.Steer && allowFencedSteer
                && status is SessionStatus.Working && entry.TurnWaiter is null
                && processSnapshot is ITurnFencedSteeringAdapter;
            if (mode == DeliveryMode.Steer
                && SteeringAdapterFor(entry, SteerSource.Agent, auto: false, systemDirective,
                    senderPersonaId, agentDepth, [], status,
                    loopActive: entry.Info.WorkLoop is not null,
                    process: processSnapshot, fencedSteer: fencedSteer,
                    senderUserId: senderUserId) is { } steerAdapter
                && await SteeringRefusalAsync(sessionId, entry, senderUserId) is null)
            {
                var intake = await TrySteerIntakeAsync(sessionId, entry, SteerSource.Agent, steerAdapter, text,
                    [], senderPersonaId, senderOrigin, senderChatName, staffNote: null, senderUserId,
                    agentDepth, senderConnectionId: null,
                    fencedExpectedTurnSeq: fencedSteer ? fencedTurnSeq : null);
                if (intake == SteerIntakeResult.Accepted)
                {
                    // Блок явный: приём уже всё сделал — ни очереди, ни прерывания, ни нового
                    // ожидателя.
                    return new SendAndWaitResult.Steered();
                }
                // C-D-H4B: исход постановки не доказан, и сверка не доказывает ни сторону —
                // ноль авто-повторов: текст НЕ ставится в очередь (очередь стала бы двойной
                // доставкой: steer мог дойти до текущего прогона, а очередь — ходом следующего),
                // отправителю идёт явный отказ с причиной; повторная подача — решение вызывающего.
                // C-D-H4B-3 (п.4 замечаний b2af50ef): причина — единый текст с карточкой отказа
                // человека и логом (SteerUnconfirmedReason): две подпричины Unconfirmed (404 по
                // непроверенному каналу либо недоступная сверка) названы обе, ни одна не
                // утверждена вместо другой.
                if (intake == SteerIntakeResult.Unconfirmed)
                    return new SendAndWaitResult.Refused(SteerUnconfirmedReason);
                // Queue — прежний путь (EnqueuePendingAsync) ниже.
            }

            var queued = await _pending.EnqueuePendingAsync(sessionId, entry, text, senderPersonaId, senderOrigin, agentDepth,
                senderChatName: senderChatName, senderUserId: senderUserId);
            // Ответ человека через REST принят в очередь — факт «человек ответил» уходит на шину
            // сразу, не дожидаясь доставки (дубль уже публиковался при первой постановке)
            if (queued is SendAndWaitResult.Queued { Duplicate: false })
                PublishRestHumanMessage(sessionId, entry, agentDepth, senderPersonaId, senderUserId, systemDirective);
            // Агентское сообщение по умолчанию (Preempt) прерывает текущий ход
            // (доставится сразу по его концу), но НЕ рушит цикл «до готово» и штаб
            // «Командной реализации» — там доклад ждёт штатного конца хода, как раньше.
            // Queue рабочего хода (Working) не прерывает: сообщение ждёт штатного
            // result, и живой процесс получает его same-process — Kill ради доставки убивал
            // бы фоновых сабагентов, работающих внутри чужого хода (диагностика обрывов
            // агентов 28.08, чат ea9a0f18). Waiting прерывается и при Queue: ход на
            // карточке разрешения сам не закончится, «не прерывать» там — висеть вечно
            // (та же логика, что у пользовательского пути в SendMessageAsync).
            // Steer не рвёт ничего, в том числе Waiting (разрез 92e77822 §2): его отказ
            // приёма — та же очередь без прерывания; рубить чужой awaited-ход из-за
            // несостоявшегося уточнения значило бы вернуть ждущему огрызок.
            // Дубликат и переполнение ничего не прерывают;
            // замороженную «Стоп» очередь агент не возобновляет — прерывать ход тоже не ему.
            // Dispatched — ход успел кончиться между снимком занятости и постановкой, и
            // доставку уже форсировал сам enqueue: прерывать теперь означало бы убить
            // собственный только что запущенный ход.
            if (queued is SendAndWaitResult.Queued { Duplicate: false, Dispatched: false }
                && entry.Info.WorkLoop is null && entry.Info.TeamImplement is null
                && !entry.QueueFrozen
                && mode != DeliveryMode.Steer
                && (mode == DeliveryMode.Preempt || status is SessionStatus.Waiting))
            {
                entry.DrainOnExitedRun = entry.RunId;
                _log.LogInformation("Interrupt адаптера {Session}: callsite=agent-message (preempt хода агента, chats_send)", sessionId);
                entry.Process?.Interrupt();
            }
            return queued;
        }

        // Чат локального проекта, устройство офлайн: агентское сообщение (chats_send,
        // будильник сторожа) ждёт устройство на сессии — принято, но хода пока не будет
        if (_process.DeviceWaitGate(entry) is { } deviceGate)
            return await _process.ParkForDeviceAsync(sessionId, entry, deviceGate, new DeviceWaitMessage(
                Guid.NewGuid().ToString("N"), text, DeviceWaitMessage.RouteAgent, DateTime.UtcNow,
                senderPersonaId, senderOrigin, agentDepth, SenderChatName: senderChatName,
                SenderUserId: senderUserId));

        if (entry.Info.ChildSpace is not null && _store.ResolveOwnerId(entry.Info) is { } childOwner)
        {
            await _settings.CatchUpChildChatAsync(sessionId, childOwner);
            // И10 (дефект a771ca12): тот же вердикт, что на хаб-пути (SendDirectAsync). Здесь отказ
            // — ответ вызывающему, а не запись в ленту: в chats_send просит хода другой чат (тот же
            // приём, что ChildTurnRefusal выше по этому методу). Без него было два прохода: при
            // живом процессе EnsureProcessAsync прошёл бы молча и ход пошёл на недопустимом
            // маршруте; при мёртвом он бросил бы ChildRouteRefusedException наружу — тот же исход
            // хаба, что исправлен правкой f974e03f (дефект f974e03f), но на этом канале он и не
            // был закрыт (п.б задачи Х-W4-81).
            if (_settings.ChildTurnRefusalFor(childOwner, entry.Info) is { } routeRefusal)
                return new SendAndWaitResult.Refused(routeRefusal);
        }
        // Аккаунт чата могли исчерпать/отключить, пока он простаивал: перед подъёмом процесса —
        // тот же тихий фейловер пула, что и в SendDirectAsync (инвариант: адаптер поднимается
        // только со здоровым ключом подписки)
        _process.TryPoolFailover(sessionId, entry);
        await _process.EnsureProcessAsync(sessionId, entry);
        entry.Accumulator?.SetPersona(entry.Info.PersonaId);

        // Авто-имя по первому сообщению — как при отправке человеком
        if (string.IsNullOrWhiteSpace(entry.Info.Name) && !entry.Info.NameLocked && entry.Info.ClaudeSessionId is null)
        {
            var title = ChatNaming.MakeChatTitle(text);
            if (!string.IsNullOrEmpty(title))
            {
                entry.Info.Name = title;
                _store.SaveSessions();
                // Фоново уточняем заголовок локальной моделью (best-effort, не блокирует ход)
                _ = _naming.RefineChatTitleAsync(sessionId, text, title, _store.ResolveOwnerId(entry.Info));
            }
        }

        // Один ожидатель на ход: параллельная отправка проиграла гонку — в очередь БЕЗ
        // прерывания (чужой ход только стартует, рубить его чужим сообщением нельзя)
        var tcs = new TaskCompletionSource<TurnResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (Interlocked.CompareExchange(ref entry.TurnWaiter, tcs, null) is not null)
        {
            var raced = await _pending.EnqueuePendingAsync(sessionId, entry, text, senderPersonaId, senderOrigin, agentDepth,
                senderChatName: senderChatName, senderUserId: senderUserId);
            if (raced is SendAndWaitResult.Queued { Duplicate: false })
                PublishRestHumanMessage(sessionId, entry, agentDepth, senderPersonaId, senderUserId, systemDirective);
            return raced;
        }
        entry.TurnWaiterBaseline = entry.Accumulator?.GetAll().Count ?? 0;

        // R1-2: маркер уже снят в начале метода (свободный чат — идущего хода нет). Awaited-ход
        // никогда не auto-ход исполнителя: взвод живёт только в SendDirectAsync по условию причины.
        await _store.ApplyStatusAsync(sessionId, entry, SessionStatus.Working);
        // Дефект приёмки 10e7114b: на этом канале (chats_send / POST /api/sessions/{id}/messages)
        // реплика писалась в историю, но её live-копии не было вовсе — открытый чат получал
        // только ответ хода («Стрим: …» + «✓ Итог»), а саму реплику человек видел лишь по
        // /history. Порядок здесь тот же, что на хаб-пути (SendDirectAsync): запись → её
        // live-баллон, и одна метка на оба канала (дефект 2b9a5252): по ней клиент опознаёт
        // живую реплику снимком истории и не печатает её дважды. Имя чата-отправителя — то же
        // поле, что у записи (S-SRV-5): без персоны отправителя подпись «Из «<имя>»» несёт оно.
        // Системные директивы в ленту не пишутся — та же отсечка, что в SendDirectAsync.
        var authorId = SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId);
        var userTs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        // Запись — через ту же точку, что у хаб-пути: RecordAcceptedUserMessageAsync обеспечивает
        // аккумулятор (EnsureAccumulatorAsync) и пишет под `Accumulator!`. Прямой вызов на
        // `Accumulator?.` при null-аккумуляторе молча пропускал запись: live-баллон ниже уходил
        // один, и после перезагрузки реплика исчезала из снимка.
        await RecordAcceptedUserMessageAsync(entry, text, [], systemDirective, auto: false,
            senderPersonaId, senderOrigin, senderChatName, staffNote: null, senderUserId, agentDepth, userTs);
        if (!systemDirective)
            await _store.BroadcastAsync(sessionId, new UserMessageMessage(text, null, senderPersonaId,
                Auto: false, senderOrigin, SenderChatName: senderChatName, Timestamp: userTs,
                SenderUserId: authorId));
        entry.TurnInWorktree = false; // сообщение = новый ход в основном дереве (зеркало Extract)
        entry.CurrentTurnSnapshot = null; // ход агента — по «Стоп» в композер не возвращается
        entry.TeamTurnFromHuman = false; // ход поднят агентом (chats_send), не человеком (M7)
        // Превью чата — сообщением агента: адаптер его больше не выставляет (см. ChatPreview)
        entry.Info.LastMessage = ChatPreview(text);
        SessionStore.NoteRunDelegation(entry, agentDepth, suppressTasksExecute: false, fromHuman: false);
        _store.NoteTurnActor(entry, senderUserId, fromHuman: false);
        Volatile.Write(ref entry.TurnFromHuman, 0); // chats_send — всегда агентский ход, даже с id человека
        PublishRestHumanMessage(sessionId, entry, agentDepth, senderPersonaId, senderUserId, systemDirective);
        await entry.Process!.SendMessageAsync(text, null, agentDepth);

        if (timeout <= TimeSpan.Zero) return new SendAndWaitResult.Running();
        var completed = await Task.WhenAny(tcs.Task, Task.Delay(timeout));
        return completed == tcs.Task
            ? new SendAndWaitResult.Completed(await tcs.Task)
            : new SendAndWaitResult.Running(); // ход продолжается, ожидатель очистит OnMessageAsync
    }

    // REST-канал (POST /sessions/{id}/messages) принимает ответ человека мимо SendDirectAsync,
    // поэтому его факт на шину издаёт отдельно (FS-E3 доработка): без этого ответ в чате задачи
    // не снимал ожидание человека. Человек — тот же признак, что у автора реплики истории
    // (HumanAuthorOf): глубина 0, персоны-отправителя нет, id пользователя известен. Агентская
    // подача (caller-сессия → глубина ≥ 1), будильник сторожа (без пользователя) события не дают.
    private void PublishRestHumanMessage(string sessionId, SessionEntry entry, int agentDepth,
        string? senderPersonaId, string? senderUserId, bool systemDirective)
    {
        // Директивная подача (передача чата, тёплая просьба) — не ответ человека, как и у издателя E3a
        if (systemDirective) return;
        if (SessionStore.HumanAuthorOf(senderUserId, agentDepth, senderPersonaId) is null) return;
        _ = _process.TurnEvents?.PublishAsync(new Turn.HumanMessageAccepted(
            new Turn.TurnContext(sessionId, _store.ResolveOwnerId(entry.Info),
                (int)(entry.Process?.SubmittedTurnSeq ?? 0) + 1, agentDepth, entry.Info.ProjectId)));
    }

    // Отправить сообщение сразу либо, если чат занят, поставить в очередь — единая точка
    // для серверных отправок (доклад исполнителя). Раньше такие ходы полагались на неявную
    // очередь семафора в адаптере: она невидима, безразмерна и молча теряет ходы при
    // Interrupt. Возвращает true, если сообщение отложено.
    //
    // kind — вид сообщения для гейта разбора очереди при активном цикле «до готово». Дефолт
    // Agent: подавляющее большинство серверных отправок — посторонние агенты, и они по-
    // прежнему ждут конца ВСЕГО цикла. Report — доклад исполнителя (TaskExecutionService.
    // ReportToDelegatorAsync): должен будить ждущий цикл, иначе координатор и исполнитель
    // зависают во взаимном ожидании. User отсюда не шлётся.
    // senderChatName (хвост S-SRV-5): подпись чата-отправителя, тот же контракт, что у
    // не-очередного пути доклада (карточка ReportUpAsync её несёт): стоявшее в очереди
    // сообщение доезжает подписанным тем же именем, что и ждало в очереди. new-параметр —
    // в конце списка (правило порядка полей, ревью S-SRV-5 п.3).
    // cause (R1-2): атрибуция прямого пути; дефолт Direct — прежнее поведение всех прочих
    // серверных отправок. Только первоначальный запуск и оклик исполнителя называют
    // TaskExecutor: по этой причине ядро решает, взводить ли per-turn маркер auto-хода.
    // Запись в очередь причину не несёт: доставка из очереди — всегда новый ход QueueAgent.
    public async Task<bool> SendOrEnqueueAsync(string sessionId, string text,
        string? senderPersonaId = null, string? senderOrigin = null,
        bool silent = false, bool suppressTasksExecute = false, string? staffNote = null,
        PendingKind kind = PendingKind.Agent, string? senderUserId = null, string? senderChatName = null,
        DeliveryCause cause = DeliveryCause.Direct,
        // Ф1 (orchestrator-guard): задача, по которой поднимался ход-реакция на доклад.
        // Едет в очередь (QueuedMessage.ReportTaskId) либо сразу в ход (NoteRunDelegation):
        // по нему на терминале хода публикуется turn/delegator-reaction.
        string? reportTaskId = null,
        // D1 (FINAL-3, дефект fc57b013): ход-решение «Завести фичу» в чате без штаба —
        // метка обсуждения едет с сообщением (в очередь и в ход): на своём конце ход
        // пройдёт разбор исхода (фича не запущена — карточка поднимется снова).
        bool discussionTurn = false)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry))
            throw new InvalidOperationException("Сессия не найдена");

        if (entry.Info.Status is SessionStatus.Working or SessionStatus.Waiting)
        {
            await _pending.EnqueuePendingAsync(sessionId, entry, text, senderPersonaId, senderOrigin,
                agentDepth: 0, silent, suppressTasksExecute, senderChatName: senderChatName, kind: kind,
                staffNote: staffNote, senderUserId: senderUserId, reportTaskId: reportTaskId,
                discussionTurn: discussionTurn);
            return true;
        }

        // Прямый путь — тот же проброс, что очередь: без него один и тот же доклад был бы
        // подписан при занятом родителе и безымян при свободном. SendMessageCoreAsync напрямую
        // (не SendMessageAsync): у хаб-обёртки имени нет, она всегда несёт null.
        await SendMessageCoreAsync(sessionId, text, [], mode: null, systemDirective: false, auto: true,
            senderPersonaId: senderPersonaId, suppressTasksExecute: suppressTasksExecute,
            senderOrigin: senderOrigin, senderChatName: senderChatName, senderConnectionId: null,
            staffNote: staffNote, cause: cause, agentDepth: 0,
            senderUserId: senderUserId, queuedShown: false,
            reportTaskId: reportTaskId, reportWindowStart: DateTime.UtcNow,
            discussionTurn: discussionTurn);
        return false;
    }

    // Шов ITurnStarter (P: очередь при постановке) не несёт атрибуцию причины — сигнатуру
    // интерфейса не расширяем. Его путь — прежний Direct: серверные отправки из очереди
    // не являются auto-ходом исполнителя (R1-2).
    Task<bool> ITurnStarter.SendOrEnqueueAsync(string sessionId, string text, string? senderPersonaId,
        string? senderOrigin, bool silent, bool suppressTasksExecute, string? staffNote,
        PendingKind kind, string? senderUserId, string? senderChatName)
        => SendOrEnqueueAsync(sessionId, text, senderPersonaId, senderOrigin, silent,
            suppressTasksExecute, staffNote, kind, senderUserId, senderChatName);

    // ITeamTurnIntake (аддендум): ядро приёма — реализующий штабной шов. Фасад держит
    // однострочную переадресацию на эти тела (места new SessionManager и код Services/Team
    // не меняются).
    Task<bool> Team.ITeamTurnIntake.SendOrEnqueueAsync(string sessionId, string text,
        string? senderPersonaId, bool silent, bool suppressTasksExecute, string? staffNote, string? senderUserId,
        bool discussionTurn)
        => SendOrEnqueueAsync(sessionId, text, senderPersonaId,
            silent: silent, suppressTasksExecute: suppressTasksExecute, staffNote: staffNote,
            senderUserId: senderUserId, discussionTurn: discussionTurn);

    // «Прервать ход» от штаба (карточка разрешения): тот же InterruptCore хоста процесса,
    // что и «Стоп» человека, но без отметки «остановлен пользователем».
    public void InterruptTurn(string sessionId) => _process.InterruptCore(sessionId, byUser: false);

    // Прервать идущий ход РАДИ очереди: убитый процесс result не пришлёт, поэтому доставку
    // разберёт exited того же прогона (DrainOnExitedRun). В отличие от «Стоп» очередь НЕ
    // морозится — прерывание здесь и есть требование доставить ждущее сообщение сейчас.
    // byUser — перебой затеял человек (кнопка на карточке очереди, его сообщение в ход, ждавший
    // его ответа): живая лента ставит на нём отметку «Ход остановлен пользователем», история
    // обязана её повторить, иначе после F5 разъедется с ней (и со сверкой длин на фронте).
    // expectedRunId/expectedTurnSeq — снимок прогона, снятый вызывающим под PendingLock: если
    // прогон успел смениться, прерывать нельзя (убили бы уже следующий ход), исход Promoted —
    // запись осталась в голове очереди и уйдёт штатным разбором. null — вызова «без снимка»
    // (прежние пути: сообщение человека и голова очереди без id), поведение как раньше.
    private PendingPreemptOutcome PreemptTurnForQueue(string sessionId, SessionEntry entry, string callsite,
        bool byUser, long? expectedRunId = null, long? expectedTurnSeq = null)
    {
        ILlmSessionAdapter? process;
        // Сверка снимка с текущим прогоном — ДО побочных эффектов (отметка истории, чистка
        // буфера маркеров убитого хода): устаревший снимок не должен трогать уже следующий ход.
        // Под тем же PendingLock, под которым снимок снят и под которым читают гейты разбора.
        lock (entry.PendingLock)
        {
            // Двойной клик по одной записи: взведение и проверка «уже взведено» — в ОДНОМ
            // замке с установкой метки, иначе два одновременных вызова оба прошли бы проверку
            // до того, как первый выставит DrainOnExitedRun, и убили бы ход дважды.
            // Только для перебоя по id (со снимком): путь «голова очереди» сохраняет прежнее
            // поведение, где повторный Interrupt никого не удивлял.
            if (expectedRunId is not null
                && entry.DrainOnExitedRun != 0 && entry.DrainOnExitedRun == entry.RunId)
                return PendingPreemptOutcome.AlreadyArmed;
            if (expectedRunId is { } run && entry.RunId != run)
                return PendingPreemptOutcome.Promoted;
            if (expectedTurnSeq is { } seq && (entry.Process?.SubmittedTurnSeq ?? 0) != seq)
                return PendingPreemptOutcome.Promoted;
            // Прерванный ход result не пришлёт — погасим маркер итерации цикла, иначе он
            // заблокирует разбор очереди (drain уступает, пока LoopTurnInFlight).
            // (S3-7d) Под PendingLock — тем же замком, что гейт drain'а: снятие атомарно
            // относительно последующего разбора, цель которого и есть доставить ждущее сейчас.
            entry.LoopTurnInFlight = false;
            entry.DrainOnExitedRun = entry.RunId;
            process = entry.Process;
        }
        if (byUser) _process.RecordUserInterrupt(sessionId, entry);
        // Ход убит — result по нему не придёт, а с ним не придёт и потребление буфера маркеров
        // (конец хода в OnMessageAsync, у штаба ещё и HandleTeamTurnEndAsync). Чистим синхронно:
        // иначе маркер мёртвого хода склеился бы с текстом следующего и применился задним
        // числом — фантомная эскалация и сдвиг стадии (класс «волны-призрака»).
        // Буфер копится в любом чате, поэтому и чистим без оглядки на режим штаба.
        lock (entry.TeamTurnLock)
        {
            entry.TeamTurnText.Clear();
            entry.TeamTurnShownLength = 0;
            entry.TurnSawAngleBracket = false;
            entry.TeamTurnAsked = false;
        }
        _log.LogInformation("Interrupt адаптера {Session}: callsite={Callsite}", sessionId, callsite);
        // Прерываем ТОТ прогон, чей снимок сверяли: поле Process могли подменить пересозданием
        // адаптера между замком и этим вызовом.
        process?.Interrupt();
        return PendingPreemptOutcome.Preempted;
    }

    // Явное «прервать ход и доставить ждущее сейчас» (кнопка на карточке очереди). Отдельно
    // от «Стоп»: тот морозит очередь и возвращает сообщение в композер, а здесь наоборот —
    // очередь разбирается сразу по exited. Без живого хода и без очереди делать нечего:
    // холостой kill убил бы чужой только что стартовавший ход. Исход — enum: клиенту нужно
    // отличить «прервали», «уже взведено» и причину отказа (каждой свой машинный код).
    // messageId — перебой ради КОНКРЕТНОЙ записи (в т.ч. агентской и не первой): она
    // переставляется в голову, чтобы штатный разбор доставил именно её; без id — прежнее
    // поведение «голова очереди».
    public PendingPreemptOutcome PreemptForPending(string sessionId, string? messageId = null)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return PendingPreemptOutcome.NothingToPreempt;

        if (messageId is null)
        {
            if (entry.Info.Status is not (SessionStatus.Working or SessionStatus.Waiting))
                return PendingPreemptOutcome.NothingToPreempt;
            // Живого прогона нет — убивать нечего, exited не придёт, а взведённая метка разбора
            // осталась бы висеть. Два случая, и оба должны получить честный отказ:
            //  • чат залип в Working/Waiting (ход убил ватчдог/сбой либо статус выставил протухший
            //    ответ на карточку) — реанимирует его «Стоп», клиенту подскажет 409;
            //  • окно ротации фолбэка (OrchestrationActive без прогона): Interrupt внутреннего
            //    адаптера там no-op, придержанного терминала у попытки нет (Held очищен при
            //    SwallowCleanup), и SettleAsync вынесет наружу пустоту — ни exited, ни доставки.
            if (entry.Process is null or { HasLiveTurn: false }) return PendingPreemptOutcome.NothingToPreempt;
            // Идёт сворачивание контекста: это тоже ход (CompactAsync → QueueTurnAsync), но обёртка
            // фолбэка его не оркеструет (_turn == null), и exited убитой компакции она ГЛОТАЕТ —
            // до SessionManager не дойдёт ничего. Перебой оставил бы чат в вечном Working с
            // застрявшей очередью, поэтому отказываем: компакция короткая, её стоит дождаться.
            if (entry.CompactRun != 0 && entry.CompactRun == entry.RunId) return PendingPreemptOutcome.NothingToPreempt;
            if (entry.QueueFrozen) return PendingPreemptOutcome.NothingToPreempt;
            lock (entry.PendingLock)
                if (entry.Pending.Count == 0) return PendingPreemptOutcome.NothingToPreempt;
            return PreemptTurnForQueue(sessionId, entry,
                "pending-preempt (кнопка «прервать и отправить»)", byUser: true);
        }

        long runId;
        long turnSeq;
        var reordered = false;
        // Вся работа с записью и снимок прогона — под одним PendingLock: перестановка атомарна
        // относительно отмены (CancelPendingAsync) и изъятия штатным разбором, а снимок прогона
        // не разъезжается с очередью.
        lock (entry.PendingLock)
        {
            // Поиск записи — ДО отказа цикла: устаревшая карточка (запись уже доставлена,
            // снята крестиком или ждёт устройство) должна получить already_delivered, а не
            // loop_active. Отказ цикла описывает судьбу ЖИВОЙ записи, а её здесь уже нет;
            // клиенту по коду важно отличить «эту запись уже доставили» от «идёт цикл».
            var index = entry.Pending.FindIndex(p => p.Id == messageId);
            // Записи уже нет: доставлена штатным разбором, снята крестиком или ждёт устройство
            // (DeviceWaitQueue — перенос, а не копия). Прерывать актуальный ход нельзя.
            if (index < 0) return PendingPreemptOutcome.AlreadyDelivered;

            // Активный цикл «до готово»: разбор при цикле подхватывает User/Report как следующие
            // итерации, а агентскую запись пропускает до конца ВСЕГО цикла — отдельным ходом
            // «сейчас» перебой не доставил бы запись ни в одном случае, лишь убил бы итерацию.
            // Решение Софьи: честный отказ, пусть запись доедет штатно.
            if (entry.Info.WorkLoop is not null) return PendingPreemptOutcome.LoopActive;

            var record = entry.Pending[index];
            // Допуск — признак самой записи (QueuedMessage.Preemptable): та же функция кормит
            // и карточку очереди в DTO, поэтому кнопка «Прервать и отправить» появляется ровно
            // там, где перебой пройдёт. Восстановление уточнения — не самостоятельный ход
            // очереди (свои признаки приёма), скрытая запись — служебная подача без карточки:
            // кнопки на них нет.
            if (!record.Preemptable) return PendingPreemptOutcome.NotPreemptable;

            // Двойной клик: запись уже в голове и разбор уже взведён на этот прогон — второй
            // Interrupt убил бы уже следующий ход, а доставка и так произойдёт по exited.
            if (index == 0 && entry.DrainOnExitedRun != 0 && entry.DrainOnExitedRun == entry.RunId)
                return PendingPreemptOutcome.AlreadyArmed;

            // Прежние отказы — те же, что у перебоя головы очереди.
            if (entry.Info.Status is not (SessionStatus.Working or SessionStatus.Waiting))
                return PendingPreemptOutcome.NothingToPreempt;
            if (entry.Process is null or { HasLiveTurn: false }) return PendingPreemptOutcome.NothingToPreempt;
            if (entry.CompactRun != 0 && entry.CompactRun == entry.RunId) return PendingPreemptOutcome.NothingToPreempt;
            if (entry.QueueFrozen) return PendingPreemptOutcome.NothingToPreempt;

            // В голову — именно эта запись; порядок остальных сохраняется (Remove + Insert(0)).
            if (index != 0)
            {
                entry.Pending.RemoveAt(index);
                entry.Pending.Insert(0, record);
                reordered = true;
            }

            runId = entry.RunId;
            turnSeq = entry.Process?.SubmittedTurnSeq ?? 0;
        }
        // Клиент обязан увидеть серверный порядок ДО перебивания: рассылка стартует здесь, а не
        // по exited убитого хода — иначе лента успела бы показать очередь в прежнем порядке
        // (переставленная запись висела бы ниже, чем её пошлёт сервер). Без перестановки
        // (index == 0 или отказ) рассылать нечего — порядок не изменился.
        if (reordered) BroadcastPendingInBackground(sessionId, entry);
        return PreemptTurnForQueue(sessionId, entry,
            "pending-preempt (кнопка «прервать и отправить»)", byUser: true,
            expectedRunId: runId, expectedTurnSeq: turnSeq);
    }

    // Рассылка очереди из СИНХРОННОГО перебоя: ошибка транспорта не должна ронять вызывающего
    // (тот же контракт, что у рассылок вне хода). Вызов стартует синхронно — в тестах и на
    // боевом пути порядок «сначала pending_messages, затем Interrupt» сохраняется.
    private void BroadcastPendingInBackground(string sessionId, SessionEntry entry) =>
        _ = _pending.BroadcastPendingAsync(sessionId, entry).ContinueWith(
            t => Console.Error.WriteLine(
                $"[SessionManager] Рассылка очереди ({sessionId}): {t.Exception?.GetBaseException().Message}"),
            CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);

    // Отменить ожидающее сообщение (крестик на карточке-призраке). false — уже доставлено.
    public async Task<bool> CancelPendingAsync(string sessionId, string messageId)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return false;
        bool removed;
        var removedWaiting = false;
        lock (entry.PendingLock)
        {
            removed = entry.Pending.RemoveAll(p => p.Id == messageId) > 0;
            // Крестик на карточке «ждёт устройство» — снимает сообщение с сессии
            if (!removed && entry.Info.DeviceWaitQueue is { } waiting && waiting.Any(m => m.Id == messageId))
            {
                var rest = waiting.Where(m => m.Id != messageId).ToList();
                entry.Info.DeviceWaitQueue = rest.Count > 0 ? rest : null;
                removed = removedWaiting = true;
            }
        }
        if (removedWaiting) _store.SaveSessions();
        if (removed) await _pending.BroadcastPendingAsync(sessionId, entry);
        return removed;
    }

    // Достать следующее сообщение и отправить его обычным ходом. Вызывается по концу хода
    // (OnMessageAsync). Замороженная «Стоп» очередь не разбирается автоматически — только
    // возобновление (новое пользовательское сообщение при свободном чате) снимает заморозку.
    // Ошибка отправки не должна ронять разбор — сообщение уже снято с очереди, иначе оно
    // застряло бы навсегда и блокировало остальные.
    public async Task DrainNextPendingAsync(string sessionId)
    {
        // Окно штатной остановки: очередь осталась в памяти и новый ход не запускает
        if (Stopping) return;
        if (!_sessions.TryGetValue(sessionId, out var entry)) return;
        if (entry.QueueFrozen) return;

        QueuedMessage? next;
        var scheduleContinue = false;
        lock (entry.PendingLock)
        {
            if (entry.QueueFrozen) return;
            // Живой ожидатель awaited-хода агента (chats_send): ход не закончен, и второй
            // параллельный ход разрешил бы его result чужому ожидателю. Fail-fast под тем же
            // замком, что изъятие сообщения; снимает ожидателя TurnCompletion — ДО запуска drain
            // по result/error/exited, поэтому второй точки правды не заводим. Гонка
            // Active + TurnWaiter (ожидатель взят, статус ещё не успел стать Working, либо уже
            // вернулся в Active) закрыта той же проверкой: статус здесь не читается вовсе.
            if (Volatile.Read(ref entry.TurnWaiter) is not null) return;
            if (entry.Info.WorkLoop is not null)
            {
                // Цикл «до готово» активен: пользовательские сообщения продолжают цикл как
                // следующие итерации, агентские ждут конца ВСЕГО цикла. Если итерация уже
                // стартует (LoopTurnInFlight — системная директива продолжения из
                // ContinueWorkLoopAsync либо ход, извлечённый здесь же в параллельном drain),
                // очередь не трогаем: иначе два хода подряд ушли бы в один процесс. Маркер
                // LoopTurnInFlight выставляем атомарно с извлечением — тогда параллельный
                // ContinueWorkLoopAsync по result увидит его и уступит, не дублируя директиву.
                if (entry.LoopTurnInFlight) return;
                // При активном цикле подхватываем не только User, но и Report (доклад исполнителя):
                // иначе доклад пролежит до конца ВСЕГО цикла, а цикл тем временем жжёт итерации в
                // фазе waiting. Посторонние Agent-сообщения по-прежнему ждут (решение владельца
                // 2026-09-01: посторонний агент не сбивает координатора).
                // SteerRestore — пользовательское продолжение (W2-INTAKE) только в виде, который
                // поднимет ход модели (SteerModelReplay=true). Ремонтную запись (false) при живом
                // цикле не подхватываем: её доставка (RepairSteerAsync) хода не поднимает, а
                // взведённый при извлечении маркер погасил бы только result этого хода — его нет,
                // и цикл встал бы до следующего сообщения человека (дефект 001bea6d). Ремонтная
                // запись ждёт конца цикла: её доставит штатный разбор после стопа (там цикла уже
                // нет). Тот же состав, что у гейта ContinueWorkLoopAsync и HasContinuingPending.
                // AgentSteerRestore (AG-4) здесь нет намеренно: агентская реплика ждёт конца
                // ВСЕГО цикла, как Agent.
                next = entry.Pending.FirstOrDefault(
                    p => p.Kind is PendingKind.User or PendingKind.Report
                        || p is { Kind: PendingKind.SteerRestore, SteerModelReplay: true });
                if (next is null)
                {
                    // Minor 6: при активном цикле, свободном маркере и пустой user-очереди
                    // (напр. сообщение удалили из очереди до exited прерванного хода, а result
                    // не пришёл) — цикл продолжит свою работу директивой, иначе он висел бы
                    // «активным» без движения. Продолжение пройдёт гейты само: если параллельный
                    // запуск (по result) уже взвёл маркер — оно сразу уступит. Тело цикла —
                    // у его владельца (фасад до шага 2), переходный хук ниже — единственная
                    // точка, где ядро знает о существовании цикла.
                    scheduleContinue = true;
                }
                else
                {
                    entry.Pending.Remove(next);
                    entry.LoopTurnInFlight = true;
                }
            }
            else
            {
                // Параллельный drain уже вытащил сообщение и отправляет — уступаем, чтобы не
                // запустить второй ход. Сообщение не теряется: по result этого хода отработает
                // следующий drain (DrainInFlight к тому моменту уже погашен).
                if (entry.DrainInFlight) return;
                next = entry.Pending.FirstOrDefault();
                if (next is not null)
                {
                    entry.Pending.RemoveAt(0);
                    entry.DrainInFlight = true;
                }
            }
        }
        if (scheduleContinue)
        {
            var request = OnLoopContinueRequested;
            if (request is not null)
                _ = Task.Run(async () =>
                {
                    try { await request(sessionId); }
                    catch (Exception ex) { Console.Error.WriteLine($"[SessionManager] Продолжение цикла из drain ({sessionId}): {ex.Message}"); }
                });
            return;
        }
        if (next is null) return;

        bool delivered = false;
        try
        {
            // Бродкаст внутри try (Minor 1): исключение хаба (disposed/отвал транспорта) не
            // должно оставлять DrainInFlight взведённым навсегда и глушить разбор очереди чата
            // до перезапуска сервера — finally гарантированно погасит флаг.
            await _pending.BroadcastPendingAsync(sessionId, entry);
            delivered = await DeliverPendingAsync(sessionId, entry, next);
        }
        finally
        {
            entry.DrainInFlight = false;
            // Гейт каскада (Minor 3): перепроверяем очередь, ТОЛЬКО если предыдущая доставка
            // выполнена (delivered — не бросилась). Имя шире «ход стартовал»: для гейта важен лишь
            // факт «доставка не провалилась». При провале (CLI не поднялся) статус не ушёл в
            // Working — без гейта перепроверка вычерпала бы ВСЮ очередь подряд, теряя каждое
            // сообщение (одно потерянное — прежнее поведение, весь хвост — регрессия). Гонка
            // «result пришёл раньше finally» (Minor 2): статус уже Idle, очередь непуста —
            // перезапуск разыграет следующее сообщение. Сам DrainNextPendingAsync имеет гейт
            // DrainInFlight, так что повторный запуск безопасен (уступит, если кто-то уже взял).
            if (delivered && !entry.QueueFrozen
                && entry.Info.Status is not (SessionStatus.Working or SessionStatus.Waiting or SessionStatus.Starting))
            {
                // Minor 2: чтение Pending.Count — под PendingLock, по конвенции файла.
                bool hasPending;
                lock (entry.PendingLock) hasPending = entry.Pending.Count > 0;
                if (hasPending)
                {
                    _ = Task.Run(async () =>
                    {
                        try { await DrainNextPendingAsync(sessionId); }
                        catch (Exception ex) { Console.Error.WriteLine($"[SessionManager] Повторный разбор очереди ({sessionId}): {ex.Message}"); }
                    });
                }
            }
        }
    }

    // Флаг «уже предупредили про opt-out»: выводим ровно один раз на инстанс процесса, иначе
    // прод-настройки с потолком 0 будут сыпать Warning на каждом ходе. opt-out — исключительный
    // кейс (тесты или явное выключение защиты), в нормальной работе потолок = 8.
    private static int _awaitExitOptOutLogged;

    // Ожидание подтверждённой смерти прогона предыдущего хода перед отложенной доставкой
    // (инцидент 2026-08-10, П2-Ф1 «сериализация на смерти»). См. комментарий в DeliverPendingAsync.
    // Потолок — Delivery:AwaitProcessExitSeconds (дефолт 8): латентность старта авто-хода в
    // секунды принята владельцем как цена за устранение класса гонок с доживающим прогоном.
    // По истечении — НЕ fail-open (вернуло бы гонку) и НЕ честная ошибка (доставка нужна):
    // прерываем доживающий прогон (фоновые агенты гибнут, добиваются в следующем ходе через
    // notification — как при смене окружения) и коротко ждём его финализации.
    // Возвращает true, если разослали фазу «queued» (ждать пришлось): тогда выходы доставки
    // без старта хода обязаны снять строку фазой «done».
    private async Task<bool> AwaitPreviousTurnExitAsync(string sessionId, SessionEntry entry)
    {
        var ceiling = int.TryParse(_config["Delivery:AwaitProcessExitSeconds"], out var s) && s >= 0
            ? s : 8;
        // Потолок 0 — отключить сериализацию (тесты, или явный opting-out). Иначе ждём смерти.
        // Один раз на процесс предупреждаем в лог: защита от гонок на смерти прогона выключена,
        // это исключительный кейс — в проде потолок должен быть положительным.
        if (ceiling <= 0)
        {
            if (Interlocked.Exchange(ref _awaitExitOptOutLogged, 1) == 0)
                _log.LogWarning(
                    "Delivery:AwaitProcessExitSeconds={Ceiling} — сериализация отложенной доставки выключена (opt-out)",
                    ceiling);
            return false;
        }
        // Предыдущий прогон уже мёртв — ждать нечего, строку «В очереди» не показываем.
        if (!SessionStore.Busy(entry.Process)) return false;

        // Карточка очереди к этому моменту уже снята (pending_messages), а баллон сообщения
        // появится только после ожидания: без фазы человек ~секунды видит пустоту.
        // Эфемерное событие в группу сессии — в history.json не пишется.
        // Исключение после рассылки queued (Interrupt, сам Broadcast) не должно оставить строку
        // «В очереди» висеть: гасим фазой done и пробрасываем дальше.
        //
        // TS-13 (решение 21eb0bcf §2б): ожидание в паспорт хода не пишется (вторая точка правды) —
        // оно в метрике ccs.delivery.await_exit_ms. Состояние ведётся до try: запись — ровно одна
        // на выход из ожидания, обычный он или по исключению; «queued» не расслан — ожидания не
        // было, записи нет (opt-out с потолком 0 и мёртвый прогон возвращаются выше, до этого блока).
        var started = DateTime.UtcNow;
        var orchestration = false;
        var ceilingHit = false;
        var awaiting = false;
        var recorded = false;
        void RecordAwaitExit()
        {
            if (!awaiting || recorded) return;
            recorded = true;
            ServerMetrics.RecordDeliveryAwaitExit(
                (long)(DateTime.UtcNow - started).TotalMilliseconds,
                ceilingHit ? "true" : "false",
                orchestration ? "true" : "false");
        }

        try
        {
            await _store.BroadcastAsync(sessionId, new TurnStartPhaseMessage("queued"));

            started = DateTime.UtcNow; // ожидание начинается здесь: время рассылки в замер не входит
            awaiting = true;
            orchestration = entry.Process?.OrchestrationActive == true && entry.Process?.HasLiveTurn != true;
            var deadline = started + TimeSpan.FromSeconds(ceiling);
            while (SessionStore.Busy(entry.Process))
            {
                if (DateTime.UtcNow >= deadline)
                {
                    ceilingHit = true;
                    _log.LogInformation(
                        "Ожидание смерти прогона {Session} истекло ({Ceiling} с) — прерываю доживание ради отложенной доставки",
                        sessionId, ceiling);
                    entry.Process?.Interrupt();
                    // Interrupt асинхронен: прогон финализируется за секунды, даём короткий grace.
                    var grace = DateTime.UtcNow + TimeSpan.FromSeconds(2);
                    while (SessionStore.Busy(entry.Process) && DateTime.UtcNow < grace)
                        await Task.Delay(50);
                    break;
                }
                await Task.Delay(50);
            }
            RecordAwaitExit();
            // orchestration=true — прогон мёртв, держит только фолбэк-оркестрация (OrchestrationActive).
            _log.LogInformation(
                "Ожидание прогона {Session} перед отложенной доставкой: waitedMs={WaitedMs} ceilingHit={CeilingHit} orchestration={Orchestration}",
                sessionId, (long)(DateTime.UtcNow - started).TotalMilliseconds, ceilingHit, orchestration);
        }
        catch
        {
            RecordAwaitExit(); // исключение в момент ожидания — запись всё равно делается, одна: флаг не даёт повторить
            // Уборочная рассылка не должна подменять исходную ошибку: без гарда её исключение
            // заменило бы причину ожидания в стексе вызывающего (причина терялась совсем).
            try
            {
                await _store.BroadcastAsync(sessionId, new TurnStartPhaseMessage("done"));
            }
            catch (Exception cleanupEx)
            {
                _log.LogWarning(
                    "Не удалось закрыть фазу «В очереди» после сбоя ожидания {Session}: {Error}",
                    sessionId, cleanupEx.Message);
            }
            throw; // пробрасываем исходное исключение ожидания
        }
        return true;
    }

    // «В очереди» была показана, а ход не стартует (отказ по зоне, парковка устройства,
    // отзыв автора, сбой доставки): снять строку фазой «done» — ClaudeSession до старта
    // не дойдёт и фазу не закроет (TS-5).
    private async Task CloseQueuedPhaseAsync(string sessionId, bool queuedShown)
    {
        if (!queuedShown) return;
        await _store.BroadcastAsync(sessionId, new TurnStartPhaseMessage("done"));
    }

    // Доставка конкретного сообщения из очереди обычным ходом (без повторных гейтов очереди).
    // Пользовательское идёт со своими вложениями и режимом; агентское — как серверная отправка.
    // Возвращает true, если доставка выполнена (ход стартовал — можно ждать result); false —
    // бросилась внутри, ход не поднялся и его повторная обработка по result не придёт (Minor 3).
    internal async Task<bool> DeliverPendingAsync(string sessionId, SessionEntry entry, QueuedMessage next)
    {
        // Сериализация отложенной доставки на смерти предыдущего хода (инцидент 2026-08-10, П2-Ф1):
        // статус Active ставится по result РАНЬШЕ, чем ClaudeSession отпустит _turnLock и финализирует
        // прогон. Старт нового хода в этом окне гоняется с доживающим процессом — same-process reuse
        // (Ч1), лок миграции (Ч2 — держатель .jsonl жив), interrupt свежего прогона. Ждём, пока прогон
        // умрёт (HasLiveTurn=false) И фолбэк-оркестрация снимется (OrchestrationActive=false) — тогда
        // _turnLock свободен, транзрипт закрыт, новый ход стартует свежим процессом. Только для
        // отложенной доставки (из Pending): свежий ход человека через SendDirectAsync сюда не попадает.
        var queuedShown = await AwaitPreviousTurnExitAsync(sessionId, entry);

        // F2-O3 доработка 2 (дельта-ревью 627bd324): гонка «отзыв против уже начатой доставки».
        // Сообщение изымается из очереди под PendingLock (DrainNextPendingAsync), а доставляется
        // вне замка: в окне между изъятием и стартом хода может прийти отзыв участника.
        // StopChatsOfRevokedMember чистит очередь, но до уже изъятых сообщений не дотягивается.
        // Без перепроверки здесь стартует ход-сирота в приватном чате отозванного: его события
        // ушли бы в user_{id}, а сам автор чата его больше не видит. Перепроверяем перед стартом:
        // автор приватного чата всё ещё участник проекта. Нет — ход не начинаем, сообщение уже
        // вычерпано. Образец — «Стоп успел снять цикл — ход-сироту не шлём» (ContinueWorkLoopAsync).
        // Обычный (не приватный) чат и чат неотозванного участника не затронуты: гейт срабатывает
        // только когда автор приватного чата выведен из проекта.
        if (PrivateChatAuthorRevoked(entry))
        {
            // Ход не стартовал. При активном цикле drain выставил LoopTurnInFlight до отправки —
            // гасим, иначе цикл завис бы на мёртвой итерации (тот же финализирующий путь, что в
            // catch ниже — тоже под PendingLock). После отзыва цикла уже нет: StopChatsOfRevokedMember
            // снимает его через InterruptCore, который гасит и маркер, — гард не срабатывает и ветка
            // доходит только до общего пути (зафиксировано тестом
            // ОтзывВОкнеДоставки_АктивныйЦиклИМаркерСнятыСтопом_ХодСиротаНеПоднят).
            if (entry.Info.WorkLoop is not null)
                lock (entry.PendingLock) entry.LoopTurnInFlight = false;
            await CloseQueuedPhaseAsync(sessionId, queuedShown);
            return false;
        }

        try
        {
            // AG-4: repair — общий финал обеих restore-записей без требования модели:
            // дописка не поднимает хода независимо от того, чьим был стир.
            if (next.Kind is PendingKind.SteerRestore or PendingKind.AgentSteerRestore
                && !next.SteerModelReplay)
            {
                await RepairSteerAsync(sessionId, entry, next, queuedShown);
                return true;
            }
            if (next.Kind is PendingKind.User or PendingKind.SteerRestore)
            {
                // Здесь остаются User и SteerRestore с требованием модели (repair снят гейтом
                // выше): текст поднимается НОВЫМ обычным ходом модели.
                // fromQueue: true — клиент рисовал призраком, бродкастим live-баллон (как auto).
                // Режим уже применён при постановке, повторно не передаём, чтобы не сбросить
                // возможную смену режима после (SetMode) — Info.Mode источник правды.
                // Имя чата-отправителя не теряется при доставке: карточка очереди показывала
                // его (PendingMessageDto), живая лента и история обязаны показать то же.
                // У пользовательских элементов его никогда нет (постановка из хаба имени не
                // несёт) — поле передаётся единообразно.
                // SteerRestore (W2-INTAKE/W3-REGRESS) — отдельная replay-ветка внутри
                // SendDirectAsync: история пропускается по HistoryRecorded, live/наблюдатель —
                // по LivePublished; недостающее дописывается здесь, ровно один раз.
                await SendDirectAsync(sessionId, entry, next.Text,
                    next.AttachedPaths ?? [], mode: next.Mode, systemDirective: false, auto: false,
                    senderPersonaId: next.SenderPersonaId, suppressTasksExecute: next.SuppressTasksExecute,
                    senderOrigin: next.SenderOrigin, senderChatName: next.SenderChatName, fromQueue: true, cause: DeliveryCause.QueueUser,
                    senderUserId: next.SenderUserId, queuedShown: queuedShown,
                    replay: next.Kind == PendingKind.SteerRestore,
                    historyRecorded: next.HistoryRecorded, livePublished: next.LivePublished,
                    replaySenderConnectionId: next.SenderConnectionId,
                    intakeTimestampMs: next.IntakeTimestampMs);
                }
            else if (next.Kind == PendingKind.AgentSteerRestore)
                // AG-4: agent replay — та же агентская доставка, что у любого сообщения
                // очереди (QueueAgent, глубина подачи не теряется), но с признаками приёма:
                // записанное при приёме не повторяется (replay-ветка SendDirectAsync по
                // HistoryRecorded/LivePublished), недостающее дописывается этой же доставкой.
                // Авторство — имена QueuedMessage, метка — та же userTs приёма (W6-REPAIR):
                // история, live и model replay одной записи не различаются ни автором, ни меткой.
                await SendDirectAsync(sessionId, entry, next.Text,
                    next.AttachedPaths ?? [], mode: null, systemDirective: false, auto: true,
                    senderPersonaId: next.SenderPersonaId, suppressTasksExecute: next.SuppressTasksExecute,
                    senderOrigin: next.SenderOrigin, senderChatName: next.SenderChatName,
                    staffNote: next.StaffNote, cause: DeliveryCause.QueueAgent, agentDepth: next.AgentDepth,
                    senderUserId: next.SenderUserId, queuedShown: queuedShown,
                    replay: true, historyRecorded: next.HistoryRecorded, livePublished: next.LivePublished,
                    replaySenderConnectionId: next.SenderConnectionId,
                    intakeTimestampMs: next.IntakeTimestampMs);
            else
                // Глубина сообщения едет в ход: агентское из очереди так же делегированное,
                // как поданное сразу (иначе chats_send, отстоявший очередь, получил бы
                // возможности хода человека). Report-реакция несёт задачу и момент постановки:
                // без них ход-реакция на терминале не опознаётся (Ф1).
                await SendMessageCoreAsync(sessionId, next.Text, [], mode: null, systemDirective: false, auto: true,
                    senderPersonaId: next.SenderPersonaId, suppressTasksExecute: next.SuppressTasksExecute,
                    senderOrigin: next.SenderOrigin, senderChatName: next.SenderChatName, senderConnectionId: null, staffNote: next.StaffNote,
                    cause: DeliveryCause.QueueAgent, agentDepth: next.AgentDepth,
                    senderUserId: next.SenderUserId, queuedShown: queuedShown,
                    reportTaskId: next.ReportTaskId, reportWindowStart: next.EnqueuedAt,
                    // D1 (FINAL-3, дефект fc57b013): метка обсуждения ход-решения едет из
                    // очереди до точки доставки хода — номер хода там известен только ей.
                    discussionTurn: next.DiscussionTurn);
            return true;
        }
        catch (Exception ex)
        {
            // При активном цикле drain выставил LoopTurnInFlight=true до отправки. Если ход
            // так и не стартовал — ход-то не пришлёт result, и маркер повис бы навсегда,
            // заблокировав разбор очереди. Сбрасываем, чтобы цикл не завис на мёртвой итерации.
            // (S3-7c) Снятие — под PendingLock, как подъём маркера в DrainNextPendingAsync:
            // гейт разбора очереди читает маркер под этим же замком, состояние маркера меняется
            // атомарно относительно операций над очередью. Сам этот catch очередь не трогает.
            if (entry.Info.WorkLoop is not null)
                lock (entry.PendingLock) entry.LoopTurnInFlight = false;
            Console.Error.WriteLine($"[SessionManager] Доставка отложенного сообщения ({sessionId}): {ex.Message}");
            await CloseQueuedPhaseAsync(sessionId, queuedShown);
            return false;
        }
    }

    // W3-REGRESS (дефект b585f956): дописывающая доставка восстановленного уточнения.
    // Ставится, когда приём закончился с незаписанной историей или недоставленным live, а
    // владелец доказательства (адаптер) не сказал, что доставка не доказана: текст уже в
    // разговоре, и новый прогон модели ему не должен — иначе уточнение стало бы вторым ходом.
    // Здесь дописывается ровно недостающее, каждый признак по своему флагу: запись в историю —
    // когда HistoryRecorded=false (тот же путь приёма, что RecordSteerUserMessageAsync),
    // live-баллон и наблюдатель — когда LivePublished=false и история на диске (тот же порядок,
    // что при приёме: баллон, которого нет в history.json, разъехался бы с лентой на F5),
    // КРОМЕ исходного отправителя: он уже нарисовал оптимистичный баллон. Ход не поднимается:
    // статус, процесс, очередь и
    // обвязки хода не трогаются; «В очереди» закрывается фазой done. Один steerId — одна такая
    // доставка: ключ держит ClaimedSteerIds, повторного сообщения тот же стир не получит.
    // W5-BLOCKERS п.6: если и дописка не удалась — реплика потеряна честно, и человек видит
    // ответ без своей реплики и без причины: к этому финалу идёт видимая плашка. Предупреждение
    // остаётся сигналом, а не ошибкой: ход, статус и доставка не меняются; Durable-гарантии
    // самому предупреждению нет (хранилище именно сломано) — сбой сохранения гасит роль
    // истории, live-карточка уходит и так.
    private const string SteerLostReason = "steer_lost";
    private const string SteerLostText = "Уточнение не удалось сохранить, оно могло быть учтено в ответе.";

    private async Task RepairSteerAsync(string sessionId, SessionEntry entry, QueuedMessage next,
        bool queuedShown)
    {
        // Порядок тот же, что при приёме: сначала история, live — только когда она на диске.
        // Баллон, которого нет в history.json, разъехался бы с лентой на первом же F5.
        // Метка — одна на историю и баллон и здесь (W6-TIMESTAMP), и это метка ПРИЁМА
        // (W6-REPAIR, дефект 51114522): она перенесена в записи (QueuedMessage.IntakeTimestampMs)
        // из состояния приёма. Суб-путь «история записана при приёме, live сорвался» без неё
        // не согласовывался: дописка при готовой истории снимала бы новую метку, и баллон
        // разъехался бы с историей на F5. Метки нет только у записей прежнего формата —
        // для них прежнее поведение: время самой дописки.
        var userTs = next.IntakeTimestampMs != 0
            ? next.IntakeTimestampMs
            : DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var historyOk = next.HistoryRecorded;
        if (!historyOk)
        {
            // Тот же путь, что при приёме: аккумулятор поднимает хост, реплика идёт в историю,
            // снимок ждём. Не удалось и здесь — реплика честно потеряна: второй попытки та же
            // причина не лечит, а третий стир того же id очередь бы не пустила.
            historyOk = await RecordSteerUserMessageAsync(entry, next.Text, next.AttachedPaths ?? [],
                next.SenderPersonaId, next.SenderOrigin, next.SenderChatName, next.StaffNote,
                next.SenderUserId, next.AgentDepth, userTs);
            if (!historyOk)
            {
                _log.LogWarning("Дописывающая запись уточнения {Session} (steer {Steer}) не удалась — реплика потеряна",
                    sessionId, next.SteerId);
                await _process.AppendStoredAsync(sessionId,
                    new StoredWorkLoopStoppedMessage(SteerLostReason, SteerLostText),
                    new WorkLoopStoppedMessage(SteerLostReason, SteerLostText));
            }
        }

        if (!next.LivePublished && historyOk)
        {
            // AG-4: авторство дописанного баллона — из самой записи (для agent-restore имена и
            // глубина подачи не теряются): та же формула и тот же состав полей, что у записи
            // выше и у приёма.
            var userMsg = new UserMessageMessage(next.Text,
                next.AttachedPaths is { Count: > 0 } paths ? paths : null, next.SenderPersonaId,
                Auto: false, next.SenderOrigin, SenderChatName: next.SenderChatName, StaffNote: next.StaffNote,
                Timestamp: userTs,
                SenderUserId: SessionStore.HumanAuthorOf(next.SenderUserId, next.AgentDepth, next.SenderPersonaId));
            if (next.SenderConnectionId is not null)
                await _store.BroadcastExceptAsync(sessionId, next.SenderConnectionId, userMsg);
            else
                await _store.BroadcastAsync(sessionId, userMsg);
            // Push-источники — ровно на этот дописанный live (при приёме они не сработали).
            if (OnUserMessage is { } observers)
            {
                _ = Task.Run(async () =>
                {
                    try { await observers(entry.Info, next.Text, next.SenderPersonaId); }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[SessionManager] Ошибка OnUserMessage ({sessionId}): {ex.Message}");
                    }
                });
            }
        }

        await CloseQueuedPhaseAsync(sessionId, queuedShown);
    }

    // F2-O3 доработка 2: автор приватного чата больше не участник проекта (или проекта нет).
    // Приватный чат виден только автору (SessionAccess.CanSee): после его отзыва сообщения и
    // ходы в этом чате некому ни показать, ни начать. Только для приватных чатов
    // (PrivateToUserId != null): общий чат принадлежит проекту и доставляется как раньше.
    private bool PrivateChatAuthorRevoked(SessionEntry entry)
    {
        if (entry.Info.PrivateToUserId is not { } author) return false;
        // Тот же признак видимости приватного чата, что у шлюзов стора (GetOwnedVisible,
        // VisibleTo): после вывода автора из проекта CanSee гаснет (ProjectAccess.Check = null),
        // и стартующий ход-сирота сливал бы события в user_{id} отозванного. Id автора входит
        // только в видимость его же чата; право уже реализовано RemoveAsync — здесь перечитывается
        // его следствие, нового права никто не получает. С S3-7 резолв проекта по сессии — внутри
        // стора (ProjectManager в зависимости ядра не входит): SessionStore.VisibleTo — ровно
        // SessionAccess.CanSee с тем же резолвом, осиротевший чат не виден (fail-closed).
        return !_store.VisibleTo(entry.Info, author);
    }

    // Режим прав, выбранный в Composer (селектор SetMode и сообщение с mode — одна точка
    // смены). Раньше он доезжал до сессии только вместе с сообщением (см. SendMessageAsync),
    // и выбор, сделанный до первого хода, терялся при уходе со страницы: UI перечитывал
    // Session.Mode и показывал прежний режим. На сам ход это не влияет — процесс claude всё
    // равно пересоздаётся в RunTurnAsync и читает --permission-mode из Info.Mode.
    // userId задан (вызов из API) — сверяется с владельцем; null — внутренний вызов.
    public Session? SetMode(string sessionId, string mode, string? userId = null)
    {
        if (!_sessions.TryGetValue(sessionId, out var entry)) return null;
        if (userId is not null && _store.ResolveOwnerId(entry.Info) != userId) return null;
        if (!Enum.TryParse<ClaudeMode>(mode, true, out var parsed))
            throw new InvalidOperationException($"Неизвестный режим: {mode}");
        // Штаб думает (Э8): на стадиях интервью и планирования чат держится в план-режиме, а
        // селектор у человека заблокирован — менять режим мимо него нельзя, иначе правки
        // перестали бы упираться в permission-механику там, где план ещё не согласован.
        // Признак — навязанный режим (SavedMode), а не стадия: у провайдера без поддержки
        // плана мы деградировали и ничего не навязывали, блокировать там нечего.
        if (entry.Info.TeamImplement is { SavedMode: not null } && parsed != ClaudeMode.Plan)
            throw new InvalidOperationException(
                "Штаб планирует. Режим вернётся после согласования плана");
        // «План» у провайдера без поддержки не принимаем — та же защита, что и на ходе
        if (parsed == ClaudeMode.Plan && !_settings.SupportsPlanMode(entry.Info.Model))
            throw new InvalidOperationException("Провайдер не поддерживает режим «План»");
        // M1: гард «координатор не пишет код» держится на permission-запросах CLI, а в
        // acceptEdits/bypassPermissions CLI не спрашивает — такой режим штабу запрещён в
        // любой точке смены, не только при включении режима (аудит 2026-08-01: обход
        // селектором в стадии волны → координатор писал файлы мимо задач).
        if (entry.Info.TeamImplement is { } teamForGuard)
            parsed = PermissionModeGuard.GuardCompatibleMode(parsed, teamForGuard.CoordinatorNoCode);
        if (entry.Info.Mode == parsed) return entry.Info;
        entry.Info.Mode = parsed;
        _store.SaveSessions();
        // Живой ход перенастраиваем на лету (control-протокол set_permission_mode):
        // новый режим применяется уже к идущему ходу, а не только со следующего.
        entry.Process?.TrySetPermissionModeLive(parsed);
        return entry.Info;
    }

}
