using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Llm.OpenCode;

// Исход терминала идущего прогона OpenCode (один терминал на ход/попытку — контракт H2C).
// SessionLost (H4B): сервер ответил 404 — сессия утрачена; ход рвётся честной ошибкой,
// без ResultMessage(success) (восстановление сессию НЕ создаёт — инвариант c2).
public enum OpenCodeRunTerminal { None, Succeeded, Failed, Interrupted, ProcessDied, SessionLost }

// Единственность терминала на поколение хода (блокер C-H4A-2; образец — QwenEndRace,
// QwenSession.cs): CLAIM терминала через Interlocked.CompareExchange — первый заявивший
// побеждает (терминал-кадр ридера ИЛИ смерть ИЛИ потеря сессии ИЛИ отмена ИЛИ dispose),
// остальные — no-op. Неатомарный check-then-set по volatile bool пускал в ленту
// ErrorMessage «Ход прерван» РЯДОМ с ResultMessage(success), если терминал-кадр и смерть
// процесса попадали в одно окно. Новый ход (ArmRun) заново открывает гонку: терминал один на
// ход, а не на жизнь процесса.
internal sealed class OpenCodeTerminalRace
{
    // 0 — гонка открыта; >0 — терминал заявлен: состояние = вид терминала + 1. Вид пишется
    // ТЕМ ЖЕ CAS, что и состояние: отдельное поле оставило бы окно «состояние заявлено,
    // вид ещё не записан», где dispose отдал бы ожидателю None (тот же дефект, что и
    // блокер C-H4A-3, только в окне эмиссии победившего терминала).
    private int _state;

    public bool TryClaim(OpenCodeRunTerminal winner) =>
        Interlocked.CompareExchange(ref _state, (int)winner + 1, 0) == 0;
    public bool IsClosed => Volatile.Read(ref _state) != 0;
    public OpenCodeRunTerminal Winner
    {
        get
        {
            var state = Volatile.Read(ref _state);
            return state == 0 ? OpenCodeRunTerminal.None : (OpenCodeRunTerminal)(state - 1);
        }
    }
    public void Reset() => Volatile.Write(ref _state, 0);
}

// =================================================================================================
// Поток событий OpenCode V2 → ServerMessage (шаг H4A, эпик c4946503).
//
// Источник: SSE `GET /api/event` (packages/protocol/openapi.json тега v2.5.1). Поток VOLATILE по
// договору тега: медленный потребитель переполняет буфер и рвёт стрим, события на время обрыва
// теряются. Отсюда два правила адаптера:
//  • обрыв НЕ маскируется успехом: терминал хода — durable-событие (execution.succeeded/failed/
//    interrupted); пока его нет, ход не считается завершённым; смерть процесса рвёт ход честной
//    ошибкой (ErrorMessage), без ResultMessage(success);
//  • восполнение пропущенного при обрыве — H4B (OpenCodeRecovery): на ПОВТОРНОМ подключении
//    (после его установления и до первого чтения потока — «подписка до чтения», блокер
//    C-H4B-4) ридер делегирует разрыв единственному владельцу восстановления, который
//    проигрывает durable-журнал сессии (GET /api/experimental/session/{sid}/log?after=...)
//    сквозь фильтры этого класса (фильтр возраста — сам дедупликатор) и перелистывает
//    ЭФЕМЕРНЫЕ pending-карточки (права/формы — в журнале их нет). Провал, прочитанный
//    после подключения, накрывает весь разрыв: окно между watermark журнала и живым
//    потоком закрыто. 404 — SessionGone: честная остановка хода, сессия НЕ создаётся
//    заново.
//
// Фильтры применения кадра (инвариант «чужие и старые события не применять» + ServerRace, c3):
//  1. ОБЛАСТЬ: событие применяется только к своей родной сессии (data.sessionID == native id).
//     ID событий OpenCode не глобально уникальны — две сессии могут выдать события с ОДИНАКОВЫМ
//     id (ServerRace), поэтому область — не id кадра, а sessionID в payload;
//  2. ВЕКОСТЬ: durable-события (есть durable.seq) применяются только при seq строго больше
//     последнего применённого — повторная доставка и отставшие кадры отбрасываются;
//  3. ПОКОЛЕНИЕ: события вывода (текст/размышление/инструменты/права) применяются только при
//     активном ходе (execution.started → терминал); поздний кадр завершённого или чужого
//     поколения хода не оживляет ленту;
//  4. ЗАКРЫТО: после DisposeAsync адаптер не применяет НИЧЕГО — поздний кадр, доставленный
//     транспортом уже после закрытия, отбрасывается.
//
// Маппинг в ленту (образец — docs/architecture/llm-providers.md §«Маппинг stream-json →
// ServerMessage», принцип «один блок — одна карточка, без дублей»):
//  • session.text.delta → TextDelta (текст блока идёт дельтами; session.text.ended НЕ
//    эмитится — полный текст дублировал бы дельты; его роль в H4B — сверка восстановления);
//  • session.reasoning.delta → ThinkingDelta;
//  • session.tool.input.started → ToolUse (карточка с именем: name живёт именно здесь,
//    session.tool.called имени не несёт), tool.input.delta → ToolInputDelta,
//    tool.success/failed → ToolResult (один результат на карточку);
//  • permission.asked → PermissionRequest (ответы once/reject — H4B, OpenControl);
//  • session.execution.succeeded → Result(success); failed → Error + Result(error_during_execution);
//    interrupted → Result(interrupted);
//  • usage/tokens/cost косятся с step.ended и usage.updated; НЕдоступное значение — null,
//    а не ноль (инвариант H2B: «недоступный usage — null с флагом, не ноль»);
//  • server.connected и прочие неизвестные типы — без эмиссии (padok не ломает ход).
// =================================================================================================

public sealed class OpenCodeEvents : IAsyncDisposable
{
    // Пауза переподключения SSE-потока (поток volatile — обрыв штатная ситуация, пока сервер жив).
    private const int ReconnectDelayMs = 250;

    private readonly OpenCodeProcess _process;
    private readonly string _sessionId;
    private readonly Func<ServerMessage, Task> _onMessage;
    // Фактический маршрут шлюза живого токена (учётка/модель хода в ResultMessage): источник —
    // ServerTurnGateway.CurrentRoute, как у эталона (ClaudeSession.UpstreamOfRun).
    private readonly Func<(string? Provider, string? Model)?>? _upstream;

    private CancellationTokenSource? _cts;
    private Task? _readerTask;
    private volatile bool _closed;
    // Блокер C-H6X-2: сигнал установления SSE-подписки GET /api/event. Раньше ридер стартовал
    // в фоне, а постановка хода полагалась на фиксированную паузу; подписка, опоздавшая
    // относительно POST /prompt, теряла события хода безвозвратно (первое подключение не
    // «разрыв», gap-восстановление его не накрывает). Сигнал зажигается, когда получены
    // заголовки успешного ответа потока; OpenCodeSession ждёт его ДО POST /prompt.
    private readonly TaskCompletionSource<bool> _connectedTcs =
        new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int _connected;

    // Состояние идущего прогона. Блокеры C-H4A-2/4:
    //  • _runBusy — ход ЗАНЯТ атомарно с ArmRun (CAS) до терминала: окно ArmRun→
    //    execution.started закрыто, второй ход отклоняется, ожидатель не подменяется;
    //  • _terminalRace — атомарный CLAIM терминала (первый заявивший побеждает).
    // _runActive — лишь факт «execution.started принят, терминала ещё нет» (HasLiveTurn).
    //
    // Блокер C-D-H4A (окно «терминал заявлен → ожидатель разрешён»): RunBusy снимается
    // в точке CLAIM, и хост по ResultMessage/ErrorMessage запускает drain, который МОЖЕТ
    // заармить новое поколение (ArmRun подменяет _terminalRace/_terminalTcs/LastTerminal),
    // пока эмиссия терминального поколения ещё идёт. Поэтому каждый терминальный путь
    // (Finalize/ProcessDied/SessionLost/Dispose/CancelRun) снимает поколение в точке claim
    // (var race/tcs = ...) и разрешает СНИМАННЫЙ TCS; LastTerminal пишется ДО ReleaseRun —
    // повторное чтение полей после await разрешало бы ожидателю НОВОГО поколения значение
    // СТАРОГО, а ожидателя старого поколения не разрешал никто (host-тас висел вечно).
    private int _runBusy;
    private volatile bool _runActive;
    private volatile OpenCodeTerminalRace _terminalRace = new();
    private TaskCompletionSource<OpenCodeRunTerminal> _terminalTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private long _lastDurableSeq = long.MinValue;
    private long _runStartMs;
    private int _steps;
    private double _costSum;
    private bool _costSeen;
    private bool _usageSeen;
    private long _usageInput, _usageOutput, _usageCacheRead, _usageCacheWrite;
    private long _stepInput, _stepOutput, _stepCacheRead, _stepCacheWrite;
    private readonly ConcurrentDictionary<string, string> _toolNames = new(StringComparer.Ordinal);

    // ─── Ledger интеракций и уточнений (H4B) ───────────────────────────────────────────────
    // Источник правды адаптера о том, что висит у сессии ПРАВОСМОТРИМО: карточки прав и форм
    // (ephemeral-события permission.asked/form.created и их урегулирование), эхо inbox-постановок
    // (steer/queue — durable session.inbox.*), журнал модели (session.model.selected,
    // session.compaction.ended — сверка c2). Просроченный ответ (requestId вне ledger) —
    // ноль действий: контрольная плоскость не трогает то, чего у сессии уже нет.
    private readonly ConcurrentDictionary<string, byte> _pendingPermissions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _pendingForms = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _steerEchoes = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _queuedItems = new(StringComparer.Ordinal);
    private volatile string? _selectedModel;
    private volatile string? _lastCompactionModel;

    public OpenCodeEvents(OpenCodeProcess process, string sessionId, Func<ServerMessage, Task> onMessage,
        Func<(string? Provider, string? Model)?>? upstream = null)
    {
        _process = process;
        _sessionId = sessionId;
        _onMessage = onMessage;
        _upstream = upstream;
    }

    // Ход активен (execution.started принят, терминал ещё не пришёл) — HasLiveTurn адаптера.
    public bool RunActive => _runActive;

    // Ход ЗАНЯТ от ArmRun до терминала (блокер C-H4A-4): guard второго хода в SendMessageAsync.
    // RunActive дырявил окно до execution.started — второй ArmRun подменял TCS ожидателя.
    public bool RunBusy => Volatile.Read(ref _runBusy) == 1;

    public OpenCodeRunTerminal LastTerminal { get; private set; }

    internal string SessionId => _sessionId;

    // Хук разрыва потока (H4B): ридер зовёт его после установления нового SSE-соединения
    // и до первого чтения потока (блокер C-H4B-4 — «подписка до чтения») — единственный
    // владелец восстановления (OpenCodeRecovery) проигрывает durable-журнал провала и
    // перелистывает ephemeral-карточки. Подставляется сессией после создания обеих половин.
    public Func<Task<OpenCodeRecoveryOutcome>>? OnStreamGap { get; set; }

    // ─── Публичная поверхность ledger (OpenCodeControl/Recovery/Session) ───────────────────

    public bool IsPendingPermission(string requestId) => _pendingPermissions.ContainsKey(requestId);
    public IReadOnlyCollection<string> PendingPermissionIds => _pendingPermissions.Keys.ToList();
    internal void TrackPendingPermission(string requestId) => _pendingPermissions[requestId] = 0;

    public bool IsPendingForm(string formId) => _pendingForms.ContainsKey(formId);
    public IReadOnlyCollection<string> PendingFormIds => _pendingForms.Keys.ToList();
    internal void TrackPendingForm(string formId) => _pendingForms[formId] = 0;

    // Эхо inbox-постановки (быстрый сигнал «сервер взял строку»): HasSteerEcho адаптера.
    public bool HasSteerEcho(string tagMessageId) => _steerEchoes.ContainsKey(tagMessageId);

    // Очередь следующего хода: принятая queue-постановка, ещё не доставленная движком.
    public bool HasQueuedItem => _queuedItems.Count > 0;

    // Журнал модели (сверка c2): выбранная модель сессии и модель последнего сжатия.
    public string? SelectedModel => _selectedModel;
    public string? LastCompactionModel => _lastCompactionModel;

    // Последний применённый durable seq (для после=журнала восстановления).
    internal long CurrentDurableSeq => _lastDurableSeq;

    // SSE-подписка хоть раз установлена (успешный ответ GET /api/event получен).
    public bool EverConnected => Volatile.Read(ref _connected) == 1;

    // Ожидание установления SSE-подписки с тайм-аутом (блокер C-H6X-2): вызывающий
    // (OpenCodeSession) не ставит ход, пока поток событий не подключён. false — тайм-аут
    // или адаптер закрыт до установления соединения.
    public async Task<bool> WaitForConnectedAsync(TimeSpan timeout, CancellationToken ct = default)
    {
        if (EverConnected) return true;
        try
        {
            return await _connectedTcs.Task.WaitAsync(timeout, ct).ConfigureAwait(false);
        }
        catch (TimeoutException) { return false; }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return false; }
    }

    public Task StartAsync(CancellationToken ct = default)
    {
        _cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        _readerTask = Task.Run(() => ReaderLoopAsync(_cts.Token));
        return Task.CompletedTask;
    }

    // Ход постановки: новый терминал-ожидатель (терминал один на ход/попытку). Вызывается
    // ДО POST prompt — терминал, пришедший до ожидания, не теряется (TCS уже создан).
    // Блокер C-H4A-4: занятость хода заявлена АТОМАРНО (CAS) — от ArmRun до терминала
    // второй ArmRun отклоняется, а не подменяет TCS: первый ожидающий (без таймаута) не
    // должен оставаться с чужим TCS навсегда.
    public void ArmRun()
    {
        if (Interlocked.CompareExchange(ref _runBusy, 1, 0) != 0)
            throw new InvalidOperationException(
                "У сессии OpenCode уже идёт ход: повторная отправка во время активного хода "
                + "отклонена (терминал один на ход/попытку).");
        _runActive = false;
        _terminalRace = new OpenCodeTerminalRace();
        LastTerminal = OpenCodeRunTerminal.None;
        _terminalTcs = new TaskCompletionSource<OpenCodeRunTerminal>(TaskCreationOptions.RunContinuationsAsynchronously);
        // Эхо/очередь уточнений — на поколение хода: steerId принадлежит конкретному ходу.
        _steerEchoes.Clear();
        _queuedItems.Clear();
    }

    // Ход освобождён: терминал заявлен (или постановка отменена/закрытие) — новый ход
    // может быть заармлен.
    private void ReleaseRun() => Volatile.Write(ref _runBusy, 0);

    // Постановка хода не состоялась (POST prompt упал): ожидатель не висит вечно.
    // Поколение снимается в точке claim (блокер C-D-H4A) — завершается снятый TCS.
    public void CancelRun()
    {
        var race = _terminalRace;
        var tcs = _terminalTcs;
        if (!RunBusy || !race.TryClaim(OpenCodeRunTerminal.None)) return; // терминал уже пришёл — отменять нечего
        ReleaseRun();
        _runActive = false;
        tcs.TrySetResult(OpenCodeRunTerminal.None);
    }

    public async Task<OpenCodeRunTerminal> WaitForTerminalAsync(CancellationToken ct)
    {
        var tcs = _terminalTcs;
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var completed = await Task.WhenAny(tcs.Task, Task.Delay(Timeout.Infinite, linked.Token)).ConfigureAwait(false);
        if (completed != tcs.Task) throw new OperationCanceledException(linked.Token);
        return await tcs.Task.ConfigureAwait(false);
    }

    // Смерть серверного процесса: активный ход рвётся честной ошибкой — обрыв связи НЕ
    // маскируется под успех (ResultMessage(success) не эмитится). Ход без arm'а (сервер умер
    // в простое) — ExitedMessage шлёт сессия отдельно.
    public async Task OnProcessDiedAsync()
    {
        if (_closed) return;
        // Блокер C-H4A-2: терминал заявляется АТОМАРНО (CAS, образец — QwenEndRace): гонка
        // «терминал-кадр ридера против смерти» даёт РОВНО один терминал — ErrorMessage
        // «Ход прерван» рядом с ResultMessage(success) больше невозможна.
        // Блокер C-D-H4A: поколение снимается в точке claim, ожидатель разрешается снятым
        // TCS — хост по ErrorMessage запускает drain, ArmRun нового поколения не перехватывает
        // разрешение старого ожидающего.
        var race = _terminalRace;
        var tcs = _terminalTcs;
        if (!RunBusy || !race.TryClaim(OpenCodeRunTerminal.ProcessDied)) return;
        LastTerminal = OpenCodeRunTerminal.ProcessDied;
        ReleaseRun();
        _runActive = false;
        await Emit(new ErrorMessage(
            "Ход прерван: сервер OpenCode (процесс движка) завершился во время хода",
            Details: "состояние сессии безвозвратно: процесс сервера мёртв, повтор хода — новая попытка"))
            .ConfigureAwait(false);
        tcs.TrySetResult(OpenCodeRunTerminal.ProcessDied);
    }

    // Сессия утрачена на сервере (404 durable-журнала/pending-списков — H4B): активный ход
    // рвётся честной ошибкой. Сессию НЕ пересоздаём (инвариант c2: 404/чужой ID не создаёт
    // сессию) — следующее отправление честно упадёт на 404 постановки.
    public async Task OnSessionLostAsync()
    {
        if (_closed) return;
        // Тот же атомарный claim терминала, что у смерти и терминал-кадра (блокер C-H4A-2),
        // и тот же снимок поколения в точке claim (блокер C-D-H4A) — см. OnProcessDiedAsync.
        var race = _terminalRace;
        var tcs = _terminalTcs;
        if (!RunBusy || !race.TryClaim(OpenCodeRunTerminal.SessionLost)) return;
        LastTerminal = OpenCodeRunTerminal.SessionLost;
        ReleaseRun();
        _runActive = false;
        await Emit(new ErrorMessage(
            "Ход прерван: сессия OpenCode потеряна на сервере (404) — состояние не восстановимо",
            Details: "восстановление не создаёт сессию заново: явная остановка вместо тихой подмены"))
            .ConfigureAwait(false);
        tcs.TrySetResult(OpenCodeRunTerminal.SessionLost);
    }
    // ─── Ридер SSE-потока ───────────────────────────────────────────────────────────────────

    private async Task ReaderLoopAsync(CancellationToken ct)
    {
        // Поток хоть раз установлен — провал значим (события на время разрыва потеряны),
        // и на ПОВТОРНОМ подключении зовём восстановление (единственный владелец —
        // OpenCodeRecovery) — ПОСЛЕ установления соединения и ДО первого чтения потока.
        var everConnected = false;
        while (!ct.IsCancellationRequested && !_closed && !_process.HasDied)
        {
            HttpResponseMessage? response = null;
            try
            {
                // ResponseHeadersRead: SSE-стрим не завершается, умолчание (буферизация тела
                // целиком) оставило бы ридер без кадров до конца жизни сервера.
                response = await _process.SendAsync(HttpMethod.Get, OpenCodeContract.EventStreamPath, null, ct,
                        HttpCompletionOption.ResponseHeadersRead)
                    .ConfigureAwait(false);
                if (!response.IsSuccessStatusCode)
                {
                    response.Dispose();
                    await Task.Delay(ReconnectDelayMs, ct).ConfigureAwait(false);
                    continue;
                }
                // Подписка установлена (заголовки потока получены) — зажигаем сигнал ДО первого
                // чтения: ожидающий постановщик хода просыпается только после реального
                // подключения, а не по фиксированной паузе.
                if (Interlocked.Exchange(ref _connected, 1) == 0)
                    _connectedTcs.TrySetResult(true);
                // Блокер C-H4B-4 (окно log.synced → SSE-переподключение): соединение
                // УСТАНАВЛИВАЕТСЯ до проигрыша журнала. Чтение журнала, issued после
                // подключения, снимает watermark (log.synced) ПОЗЖЕ момента подключения:
                // durable-события на время разрыва накрыты журналом (after=lastAppliedSeq),
                // события после watermark приходят живым потоком. Старый порядок (провал
                // ДО переподключения) оставлял окно (watermark, задержка+подключение):
                // терминал, попавший в него, терялся до СЛЕДУЮЩЕГО разрыва, а
                // WaitForTerminalAsync висел вечно. Провал завершается до первого чтения
                // потока: живые кадры, накопленные на время проигрыша, прочитываются
                // позже, а фильтр возраста отбрасывает их повторы — журнал живой хвост
                // не обгоняет. 404 — честная остановка хода.
                if (everConnected && OnStreamGap is { } gap)
                {
                    try
                    {
                        var outcome = await gap().ConfigureAwait(false);
                        if (outcome == OpenCodeRecoveryOutcome.SessionGone)
                            await OnSessionLostAsync().ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine($"[OpenCodeEvents] Восстановление после разрыва упало: {ex.Message}");
                    }
                }
                everConnected = true;
                await ReadSseAsync(response, ct).ConfigureAwait(false);
                response.Dispose();
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested || _closed) { break; }
            catch (Exception) { if (_closed || _process.HasDied || ct.IsCancellationRequested) break; }
            if (_closed || _process.HasDied || ct.IsCancellationRequested) break;
            try { await Task.Delay(ReconnectDelayMs, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) { break; }
        }
    }

    // Кадр SSE: поля «event:» и «data:» (несколько data-строк склеиваются через \n — стандарт
    // SSE), пустая строка — граница кадра. Строки «:» — комментарий/keepalive.
    private async Task ReadSseAsync(HttpResponseMessage response, CancellationToken ct)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        string? pendingType = null;
        StringBuilder? dataLines = null;
        string? line;
        while ((line = await reader.ReadLineAsync(ct).ConfigureAwait(false)) is not null)
        {
            if (_closed || ct.IsCancellationRequested) return;
            if (line.Length == 0)
            {
                // Реальный сервер v2.5.1 шлёт кадры БЕЗ строки «event:» — только «data: {...}»
                // с типом внутри JSON (сохранено в фикстурах аудита H6M). Фильтр по pendingType
                // здесь молча терял все события хода (на двойниках с «event:» не воспроизводилось).
                if (dataLines is { Length: > 0 })
                    await ApplyRawFrameAsync(pendingType, dataLines.ToString()).ConfigureAwait(false);
                pendingType = null;
                dataLines = null;
                continue;
            }
            if (line[0] == ':') continue;
            var colon = line.IndexOf(':');
            var field = colon >= 0 ? line[..colon] : line;
            var value = colon >= 0 ? line[(colon + 1)..].TrimStart(' ') : string.Empty;
            if (field == "event") pendingType = value;
            else if (field == "data")
            {
                dataLines ??= new StringBuilder();
                if (dataLines.Length > 0) dataLines.Append('\n');
                dataLines.Append(value);
            }
        }
    }

    // ─── Применение кадра: четыре фильтра, затем маппинг ───────────────────────────────────

    // Внутренний вход кадра: его зовёт и ридер, и тесты (поздний кадр закрытого адаптера —
    // детерминированно, без гонки с транспортом).
    internal async Task ApplyRawFrameAsync(string? sseType, string dataJson)
    {
        // Фильтр 4 (ЗАКРЫТО): после закрытия адаптер не применяет ничего.
        if (_closed) return;

        JsonDocument doc;
        try { doc = JsonDocument.Parse(dataJson); }
        catch (JsonException) { return; /* мусор вместо кадра — не роняем ход */ }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            var type = sseType
                       ?? (root.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String
                           ? t.GetString() : null);
            if (string.IsNullOrEmpty(type)) return;
            // server.connected и прочие события без sessionID — не события хода, эмиссии нет.
            if (!root.TryGetProperty("data", out var data) || data.ValueKind != JsonValueKind.Object) return;

            // Фильтр 1 (ОБЛАСТЬ): чужие события не применяем. Область — родная сессия, а не id
            // кадра: id событий OpenCode не глобальны, две сессии выдают события с одинаковым id.
            // Исключение — формы (schema/form.ts:173 тега): data form.created/replied/cancelled
            // несут {form: Form.Info}, sessionID лежит ВНУТРИ form; область всё равно сверяется,
            // но по вложенному ключу (иначе события форм отбрасывались бы фильтром всегда).
            var sid = data.TryGetProperty("sessionID", out var s) && s.ValueKind == JsonValueKind.String
                ? s.GetString() : null;
            if (sid is null && Child(data, "form") is { } formScope)
                sid = Str(formScope, "sessionID");
            if (sid is null || !string.Equals(sid, _sessionId, StringComparison.Ordinal)) return;

            // Фильтр 2 (ВЕКОСТЬ): durable-события — только при seq строго свежее. Повторная
            // доставка и отставшие кадры отбрасываются (aggregateID — та же область, что фильтр 1).
            if (root.TryGetProperty("durable", out var durable) && durable.ValueKind == JsonValueKind.Object
                && durable.TryGetProperty("aggregateID", out var agg) && agg.ValueKind == JsonValueKind.String
                && string.Equals(agg.GetString(), _sessionId, StringComparison.Ordinal)
                && durable.TryGetProperty("seq", out var seqEl) && seqEl.TryGetInt64(out var seq))
            {
                if (seq <= _lastDurableSeq) return;
                _lastDurableSeq = seq;
            }

            // Фильтр 3 (ПОКОЛЕНИЕ): события вывода — только при активном ходе. После терминала
            // поздний кадр старого поколения ленту не трогает.
            if (IsOutputEvent(type) && !_runActive) return;

            await DispatchAsync(type, data, root).ConfigureAwait(false);
        }
    }

    private static bool IsOutputEvent(string type) =>
        type is OpenCodeContract.EvTextDelta or OpenCodeContract.EvReasoningDelta
            or OpenCodeContract.EvToolInputStarted or OpenCodeContract.EvToolInputDelta
            or OpenCodeContract.EvToolSuccess or OpenCodeContract.EvToolFailed
            // Интерактивные карточки живого хода (права — H4A, формы-вопросы — H4B): поздний
            // кадр завершённого поколения хода не оживляет ленту новой карточкой.
            or OpenCodeContract.EvPermissionAsked or OpenCodeContract.EvFormCreated;

    private async Task DispatchAsync(string type, JsonElement data, JsonElement root)
    {
        switch (type)
        {
            case OpenCodeContract.EvExecutionStarted:
                // Чужой/осиротевший started (ход не arm'ан либо терминал уже был) — не применяем.
                if (!RunBusy || _terminalRace.IsClosed) return;
                _runActive = true;
                ResetRunAccumulators();
                _runStartMs = CreatedMs(root);
                return;

            case OpenCodeContract.EvTextDelta:
                if (Str(data, "delta") is { } delta) await Emit(new TextDeltaMessage(delta)).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvReasoningDelta:
                if (Str(data, "delta") is { } reasoning) await Emit(new ThinkingDeltaMessage(reasoning)).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvToolInputStarted:
                // Имя инструмента живёт именно в input.started: session.tool.called имени не несёт
                // (сверено по openapi.json тега v2.5.1 — data {sessionID, assistantMessageID, id,
                // input, executed, native}). Карточка — на старте ввода, дельты входа — на карточку.
                if (Str(data, "id") is { } toolId && Str(data, "name") is { } toolName)
                {
                    _toolNames[toolId] = toolName;
                    await Emit(new ToolUseMessage(toolId, toolName, new Dictionary<string, object>()))
                        .ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvToolInputDelta:
                if (Str(data, "id") is { } inputToolId && Str(data, "delta") is { } inputDelta)
                    await Emit(new ToolInputDeltaMessage(inputToolId, inputDelta)).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvToolSuccess:
                await EmitToolResultAsync(data, isError: false).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvToolFailed:
                await EmitToolResultAsync(data, isError: true).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvPermissionAsked:
                // Карточка уходит в ленту И в ledger: ответ (once/reject — OpenControl H4B)
                // принимается только по заявленному запросу (просроченный ответ — ноль действий).
                if (Str(data, "id") is { } permId && Str(data, "action") is { } permAction)
                {
                    _pendingPermissions[permId] = 0;
                    await Emit(new PermissionRequestMessage(permId, permAction, BuildPermissionInput(data)))
                        .ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvPermissionReplied:
                // data {sessionID, requestID, reply: once|always|reject}. Запрос снят с висения —
                // из ledger; карточка гаснет на всех устройствах. Путь ответа пользователя
                // (TurnProcessHost) рассылает вердикт сам; поток — источник для всего остального
                // (урегулирование сервером, пакетный отказ при остановке хода, close сессии).
                if (Str(data, "requestID") is { } repliedId)
                {
                    _pendingPermissions.TryRemove(repliedId, out _);
                    var reply = Str(data, "reply");
                    await Emit(new InteractionResolvedMessage("permission", repliedId,
                        Decision: reply is "once" or "always" ? "allowed" : "denied"))
                        .ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvFormCreated:
                // data {form: Form.Info{id, sessionID, title, metadata?, fields}} — вопрос движка.
                // Область сверяется по form.sessionID (у MCP-elicitation возможен sentinel-владелец
                // «global» — чужая форма не применяется). Карточка — в ленту и в ledger (ответ/
                // отмена — раздельные операции OpenControl).
                if (Child(data, "form") is { } form
                    && Str(form, "id") is { } formId
                    && Str(form, "sessionID") is { } formSid
                    && string.Equals(formSid, _sessionId, StringComparison.Ordinal)
                    && !_pendingForms.ContainsKey(formId))
                {
                    _pendingForms[formId] = 0;
                    await Emit(new AskQuestionMessage(formId, BuildFormInput(form))).ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvFormReplied:
                // data {id, sessionID, answer: Form.Answer} — форма урегулирована ответом.
                if (Str(data, "id") is { } answeredId)
                {
                    _pendingForms.TryRemove(answeredId, out _);
                    await Emit(new InteractionResolvedMessage("question", answeredId,
                        Answers: Child(data, "answer") is { } answer
                            ? JsonSerializer.Deserialize<object>(answer.GetRawText()) : null))
                        .ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvFormCancelled:
                // data {id, sessionID} — форма отменена (в т.ч. отменой OpenControl при остановке).
                if (Str(data, "id") is { } cancelledFormId)
                {
                    _pendingForms.TryRemove(cancelledFormId, out _);
                    await Emit(new InteractionResolvedMessage("question", cancelledFormId))
                        .ConfigureAwait(false);
                }
                return;

            case OpenCodeContract.EvModelSelected:
                // data {sessionID, model: Model.Ref, previous} — DURABLE-журнал выбора модели
                // (сверка c2: модель хода/сжатия сверяется с журналом, а не с обещанием HTTP).
                if (Child(data, "model") is { } selected) _selectedModel = Str(selected, "id");
                return;

            case OpenCodeContract.EvCompactionStarted:
                // Индикатор «Сжимаю…» (словарь фронта: status=compacting).
                await Emit(new CompactStatusMessage("compacting", null, null)).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvCompactionEnded:
                // data {sessionID, reason: auto|manual, model, native, text, cost, tokens} —
                // разделитель границы + гашение индикатора; модель сжатия — в журнал сверки (c2).
                if (Child(data, "model") is { } compModel) _lastCompactionModel = Str(compModel, "id");
                await Emit(new CompactBoundaryMessage(
                    Str(data, "reason") == "manual" ? "manual" : "auto", null, null)).ConfigureAwait(false);
                await Emit(new CompactStatusMessage("completed", "completed", null)).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvCompactionFailed:
                // data {sessionID, reason, error, inputID, cost, tokens} — ошибка сжатия в ленту.
                await Emit(new CompactStatusMessage("failed", "failed",
                    Child(data, "error") is { } compError ? Str(compError, "message") : null))
                    .ConfigureAwait(false);
                return;

            case OpenCodeContract.EvInboxEnqueued:
                // data {inboxID, sessionID, item{type, payload, delivery}} — постановка принята
                // движком (эхо-сигнал для HasSteerEcho; queue-элемент — HasQueuedItem адаптера).
                if (Str(data, "inboxID") is { } enqueuedId)
                {
                    _steerEchoes[enqueuedId] = 0;
                    if (Child(data, "item") is { } enqItem && Str(enqItem, "delivery") == "queue")
                        _queuedItems[enqueuedId] = 0;
                }
                return;

            case OpenCodeContract.EvInboxDelivered:
                // data {inboxID, sessionID} — элемент доставлен прогону: эхо остаётся (сигнал),
                // очередь следующего хода освобождается.
                if (Str(data, "inboxID") is { } deliveredId)
                {
                    _steerEchoes[deliveredId] = 0;
                    _queuedItems.TryRemove(deliveredId, out _);
                }
                return;

            case OpenCodeContract.EvInboxCancelled:
                // data {inboxID, sessionID} — отменённая постановка не считается эхом.
                if (Str(data, "inboxID") is { } cancelledInboxId)
                {
                    _steerEchoes.TryRemove(cancelledInboxId, out _);
                    _queuedItems.TryRemove(cancelledInboxId, out _);
                }
                return;

            case OpenCodeContract.EvStepEnded:
                _steps++;
                // Стоимость — дробная: TryNumber (long) обрезал бы 0.01 в ноль — нужен
                // отдельный decimal-ридер (дефект пойман тестом ПолныйХод).
                var stepCost = TryDecimal(data, "cost");
                if (stepCost.HasValue) { _costSum += stepCost.Value; _costSeen = true; }
                if (Child(data, "tokens") is { } stepTokens) AccumulateStepTokens(stepTokens);
                return;

            case OpenCodeContract.EvUsageUpdated:
                // Снимок накопленного счёта: последний важнее суммы шагов (семантика тега
                // уточняется на стенде — H6P сверяет счётчики с контрольным журналом).
                if (Child(data, "tokens") is { } snapshot) ReadUsageSnapshot(snapshot);
                _usageSeen = true;
                return;

            case OpenCodeContract.EvExecutionSucceeded:
                await FinalizeAsync(OpenCodeRunTerminal.Succeeded, root, data).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvExecutionFailed:
                await FinalizeAsync(OpenCodeRunTerminal.Failed, root, data).ConfigureAwait(false);
                return;

            case OpenCodeContract.EvExecutionInterrupted:
                await FinalizeAsync(OpenCodeRunTerminal.Interrupted, root, data).ConfigureAwait(false);
                return;

            // session.status/idle, session.text.ended (полный текст дублировал бы дельты),
            // session.tool.called/input.ended/progress, server.connected и неизвестные типы —
            // без эмиссии: лента и так получена дельтами, padok формата ход не ломает.
        }
    }

    private async Task EmitToolResultAsync(JsonElement data, bool isError)
    {
        if (Str(data, "id") is not { } toolId) return;
        var content = isError
            ? (Str(Child(data, "error") ?? default, "message") ?? "Инструмент завершился ошибкой")
            : ExtractToolContent(data);
        // FinishedAt не проставляем: метку времени результата ставит SessionManager (как у эталона).
        await Emit(new ToolResultMessage(toolId, content, isError)).ConfigureAwait(false);
    }

    private async Task FinalizeAsync(OpenCodeRunTerminal kind, JsonElement root, JsonElement data)
    {
        // Терминал один на ход/попытку: чужое поколение или повтор — отбрасываются. CLAIM
        // атомарный (CAS, блокер C-H4A-2): ридер против смерти/отмены/dispose — первый
        // заявивший побеждает, второй no-op.
        // Блокер C-D-H4A: окно «терминал заявлен → ожидатель разрешён». RunBusy снят в точке
        // claim; хост по ResultMessage запускает drain и МОЖЕТ заармить новое поколение
        // (ArmRun подменяет race/LastTerminal/TCS), пока эмиссия ещё идёт. Поле, прочитанное
        // после await, отдало бы НОВОМУ поколению значение СТАРОГО терминала, а ожидатель
        // СТАРОГО поколения (снимок TCS в WaitForTerminalAsync) не разрешал никто — host-тас
        // висел вечно, DrainInFlight глушил очередь чата. Поколение снимается в точке claim,
        // LastTerminal пишется ДО ReleaseRun, разрешается снятый TCS.
        var race = _terminalRace;
        var tcs = _terminalTcs;
        if (!RunBusy || !race.TryClaim(kind)) return;
        LastTerminal = kind;
        ReleaseRun();
        _runActive = false;
        // Поколение хода закрыто: висящих карточек прав/форм у него больше нет (движок их
        // урегулировал или снял при остановке) — просроченный ответ по старому id даёт ноль
        // действий.
        _pendingPermissions.Clear();
        _pendingForms.Clear();
        var durationMs = Math.Max(0, CreatedMs(root) - _runStartMs);
        var (upstreamProvider, upstreamModel) = _upstream?.Invoke() ?? (null, null);

        switch (kind)
        {
            case OpenCodeRunTerminal.Succeeded:
                await Emit(new ResultMessage("success", durationMs, _steps, BuildUsage(),
                    _costSeen ? _costSum : null, UpstreamModel: upstreamModel,
                    UpstreamProvider: upstreamProvider,
                    // Факты движка (H5B): BuildUsage() — итог самого движка (null — движок
                    // usage не отдал, пропуск нулём не заменяется); расход хода пишется этим
                    // же ResultMessage одним источником.
                    HarnessKey: HarnessContract.OpenCodeV2, ContractVersion: HarnessContract.Version))
                    .ConfigureAwait(false);
                break;
            case OpenCodeRunTerminal.Failed:
                // Отказ хода: Error, затем Result (образец эталона: result → Error, потом Result).
                // Структурированная ошибка — в payload самого события (data.error тега v2.5.1).
                var errEl = Child(data, "error");
                var errType = errEl is { } e ? Str(e, "type") ?? "unknown" : "unknown";
                var errMessage = errEl is { } em ? Str(em, "message") : null;
                string? errStatus = errEl is { } es && TryNumber(es, "status") is { } st
                    ? st.ToString() : null;
                await Emit(new ErrorMessage($"Ход завершился ошибкой: {errType}", Details: errMessage))
                    .ConfigureAwait(false);
                await Emit(new ResultMessage("error_during_execution", durationMs, _steps, BuildUsage(),
                    _costSeen ? _costSum : null, ApiErrorStatus: errStatus,
                    UpstreamModel: upstreamModel, UpstreamProvider: upstreamProvider,
                    HarnessKey: HarnessContract.OpenCodeV2, ContractVersion: HarnessContract.Version))
                    .ConfigureAwait(false);
                break;
            case OpenCodeRunTerminal.Interrupted:
                await Emit(new ResultMessage("interrupted", durationMs, _steps, BuildUsage(),
                    _costSeen ? _costSum : null, UpstreamModel: upstreamModel,
                    UpstreamProvider: upstreamProvider,
                    HarnessKey: HarnessContract.OpenCodeV2, ContractVersion: HarnessContract.Version))
                    .ConfigureAwait(false);
                break;
        }
        tcs.TrySetResult(kind);
    }

    public async ValueTask DisposeAsync()
    {
        // Фильтр 4 закрывается ПЕРВЫМ: даже кадр, доставленный транспортом после закрытия,
        // в ленту не попадёт.
        _closed = true;
        // Закрытие до установления подписки не оставляет ожидающего до тайм-аута.
        _connectedTcs.TrySetResult(false);
        // После закрытия активного хода нет: HasLiveTurn адаптера отвечает честно.
        _runActive = false;
        // Блокер C-H4A-3: dispose посреди хода — НЕ штатное завершение. Пока терминал не
        // заявлен, ход рвётся честно: ожидающий (SendMessageAsync) получает явное
        // исключение, а не тихий LastTerminal=None («ход нормально кончился посреди
        // работы» — был дефектом). Терминал уже заявлен — TCS заполнен, повторный TrySet
        // — no-op.
        // Блокер C-D-H4A: поколение снимается в начале (race/tcs — одна пара), между
        // ReleaseRun и TrySetException успевает ArmRun хостового drain'а — повторное
        // чтение поля отдало бы исключение/значение ЧУЖОМУ поколению, а ожидающий
        // снимаемого поколения не получил бы разрешения.
        var race = _terminalRace;
        var tcs = _terminalTcs;
        if (RunBusy && race.TryClaim(OpenCodeRunTerminal.Interrupted))
        {
            LastTerminal = OpenCodeRunTerminal.Interrupted;
            ReleaseRun();
            tcs.TrySetException(new InvalidOperationException(
                "Ход OpenCode прерван: адаптер dispose'нут посреди хода — ход не завершился "
                + "нормально (терминала нет)."));
        }
        else
        {
            // Ожидающий терминал (SendMessageAsync) разблокируется. Если терминал уже заявлен
            // (победитель в середине эмиссии), ожидатель получает ЗНАЧЕНИЕ ПОБЕДИТЕЛЯ, а не
            // LastTerminal=None — тихое «завершилось нормально» посреди хода.
            tcs.TrySetResult(race.IsClosed ? race.Winner : LastTerminal);
        }
        _cts?.Cancel();
        if (_readerTask is not null)
        {
            try { await _readerTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false); }
            catch { /* ридер добьётся отмены сам — ожидание best-effort */ }
        }
    }

    // ─── Хелперы разбора и эмиссии ──────────────────────────────────────────────────────────

    private async Task Emit(ServerMessage message)
    {
        try { await _onMessage(message).ConfigureAwait(false); }
        catch (Exception ex)
        {
            // Сообщение клиенту — best-effort (образец ClaudeSession): падение подписчика не
            // рвёт ридер потока событий, но и не глотается молча.
            Console.Error.WriteLine($"[OpenCodeEvents] OnMessage упал ({message.GetType().Name}): {ex.Message}");
        }
    }

    private void ResetRunAccumulators()
    {
        _steps = 0;
        _costSum = 0;
        _costSeen = false;
        _usageSeen = false;
        _usageInput = _usageOutput = _usageCacheRead = _usageCacheWrite = 0;
        _stepInput = _stepOutput = _stepCacheRead = _stepCacheWrite = 0;
        _toolNames.Clear();
    }

    private UsageInfo? BuildUsage()
    {
        if (_usageSeen) return new UsageInfo((int)_usageInput, (int)_usageOutput, (int)_usageCacheRead, (int)_usageCacheWrite);
        if (_steps > 0) return new UsageInfo((int)_stepInput, (int)_stepOutput, (int)_stepCacheRead, (int)_stepCacheWrite);
        // Недоступное значение — null, а не ноль (инвариант H2B).
        return null;
    }

    // Токены шага (session.step.ended): суммируются в счётчик шагов хода — запасной источник
    // Usage, когда usage.updated за весь ход не приходил.
    private void AccumulateStepTokens(JsonElement tokens)
    {
        if (TryNumber(tokens, "input") is { } i) _stepInput += i;
        if (TryNumber(tokens, "output") is { } o) _stepOutput += o;
        if (Child(tokens, "cache") is { } cache)
        {
            if (TryNumber(cache, "read") is { } r) _stepCacheRead += r;
            if (TryNumber(cache, "write") is { } w) _stepCacheWrite += w;
        }
    }

    private void ReadUsageSnapshot(JsonElement tokens)
    {
        if (TryNumber(tokens, "input") is { } i) _usageInput = i;
        if (TryNumber(tokens, "output") is { } o) _usageOutput = o;
        if (Child(tokens, "cache") is { } cache)
        {
            if (TryNumber(cache, "read") is { } r) _usageCacheRead = r;
            if (TryNumber(cache, "write") is { } w) _usageCacheWrite = w;
        }
    }

    private static JsonElement? Child(JsonElement parent, string name) =>
        parent.ValueKind == JsonValueKind.Object && parent.TryGetProperty(name, out var child) ? child : null;

    private static string? Str(JsonElement parent, string name) =>
        Child(parent, name) is { } child && child.ValueKind == JsonValueKind.String ? child.GetString() : null;

    private static long? TryNumber(JsonElement parent, string name)
    {
        if (Child(parent, name) is not { } child) return null;
        return child.ValueKind switch
        {
            JsonValueKind.Number when child.TryGetInt64(out var i) => i,
            JsonValueKind.Number => (long)child.GetDouble(),
            _ => null,
        };
    }

    // Дробное число (стоимость шага): не обрезается до целого, в отличие от TryNumber.
    private static double? TryDecimal(JsonElement parent, string name)
    {
        if (Child(parent, name) is not { } child) return null;
        return child.ValueKind == JsonValueKind.Number ? child.GetDouble() : null;
    }

    private static long CreatedMs(JsonElement root) =>
        TryNumber(root, "created") ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // Вход карточки прав: данные запроса (Permission.Request тега) — resources/save/message.
    // internal static — общий билдер и для перелиста pending после разрыва (OpenCodeRecovery).
    internal static object BuildPermissionInput(JsonElement data)
    {
        var input = new Dictionary<string, object?>();
        if (Child(data, "resources") is { } resources) input["resources"] = resources;
        if (Child(data, "save") is { } save) input["save"] = save;
        if (Child(data, "message") is { } message) input["message"] = message;
        return input;
    }

    // Вход карточки вопроса из Form.Info тега (id/sessionID в карточку не дублируются: они —
    // ToolUseId сообщения). internal static — общий билдер для перелиста (OpenCodeRecovery).
    internal static object BuildFormInput(JsonElement form)
    {
        var input = new Dictionary<string, object?>();
        if (Str(form, "title") is { } title) input["title"] = title;
        if (Child(form, "fields") is { } fields) input["fields"] = fields;
        if (Child(form, "metadata") is { } metadata) input["metadata"] = metadata;
        return input;
    }

    // Содержимое результата инструмента: текстовые части через \n, файловые — их uri
    // (Tool.Content тега: text | file {uri, mime, name?}).
    private static string ExtractToolContent(JsonElement data)
    {
        if (Child(data, "content") is not { } content || content.ValueKind != JsonValueKind.Array) return string.Empty;
        var sb = new StringBuilder();
        foreach (var part in content.EnumerateArray())
        {
            var partType = part.ValueKind == JsonValueKind.Object && part.TryGetProperty("type", out var t)
                ? t.GetString() : null;
            string? value = partType switch
            {
                "text" => Str(part, "text"),
                "file" => Str(part, "uri"),
                _ => null,
            };
            if (string.IsNullOrEmpty(value)) continue;
            if (sb.Length > 0) sb.Append('\n');
            sb.Append(value);
        }
        return sb.ToString();
    }
}