using System.Diagnostics;
using System.Text;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services;

internal class TurnAccumulator
{
    private string? _saveKey;
    private readonly List<StoredMessage> _history;
    private readonly List<StoredMessage> _currentTurn = [];
    // Внеходовые строки, пришедшие посреди поста (правка файла не этим чатом): попадают в
    // ход не сразу, а следом за текстом — см. OnFileChanged и хвост FlushBuffers.
    private readonly List<StoredMessage> _outOfTurn = [];
    private readonly Dictionary<string, StoredToolUseMessage> _pendingTools = [];
    // Для обновления решения (resolved) уже добавленных карточек вопроса/плана
    private readonly Dictionary<string, StoredAskQuestionMessage> _pendingQuestions = [];
    private readonly Dictionary<string, StoredPlanReviewMessage> _pendingPlans = [];
    private readonly StringBuilder _textBuf = new();
    private readonly StringBuilder _thinkingBuf = new();
    // Волна 7 (утечка маркеров протокола в сохранённой истории, прод 2026-08-02): весь сырой
    // текст ХОДА целиком (не чистится в FlushBuffers, только на границе хода в FlushAsync) —
    // маркер `<team:work>`/`<escalate:*>` в длинном структурированном ответе координатора может
    // открыться до, а закрыться ПОСЛЕ вызова инструмента/карточки плана/вопроса (все они дёргают
    // FlushBuffers), и раньше пара искалась в каждом куске между flush'ами по отдельности —
    // разъехавшиеся половины маркера не находили друг друга и утекали в историю буквально.
    // Считаем «безопасный» текст от ВСЕГО _teamRawText сразу, как это уже делает живая
    // трансляция (SessionManager.OnMessageAsync, entry.TeamTurnText) — и берём только новый
    // хвост поверх уже показанного (_teamShownLength), симметрично тому же приёму.
    private readonly StringBuilder _teamRawText = new();
    private int _teamShownLength;
    // Защищает ВСЁ изменяемое состояние (_history/_currentTurn/буферы/pending-словари):
    // мутации идут из пампа stdout, SignalR-вызовов (ответы на вопросы/планы) и фонового
    // опроса billing-events fal.ai, чтение — из HTTP-потоков (GetAll).
    // Локи короткие, await под ними нет.
    private readonly object _lock = new();
    // Сериализует запись history.json: снапшоты сохраняются и из пампа (awaited),
    // и fire-and-forget из SessionManager, и consumer'ом очереди ниже — без семафора
    // записи конкурируют за файл
    private readonly SemaphoreSlim _saveLock = new(1, 1);
    // Очередь записи истории (H1/H2, волна 2 chat-perf-w2): один экземпляр на аккумулятор.
    // Ключ (_saveKey) и семафор (_saveLock) принадлежат аккумулятору — очередь берёт их
    // как данные и держит окно коалесцирования, pending-запросы и очередь batch'ей (H2).
    // Барьеры (SaveSnapshotAsync/FlushAsync/FlushPendingAsync) едут через того же consumer'а
    // (BarrierAsync): await барьера завершается после записи предшествующих мутаций —
    // durable до выхода обработчика (result/error/steering) и немедленный сброс
    // (interrupt/shutdown/save-key/delete).
    private readonly SessionHistoryWriteQueue _writeQueue;

    // Метрики фаз записи хода (CP2-00, телеметрия без смены поведения): счётчики идут под
    // _lock как состояние аккумулятора, живут с сессией. Дельта — через TakeWritePhaseDelta:
    // подписчик паспортов снимает её в turn/completed, остаток уезжает в следующий ход.
    private long _phaseSaveCount;
    private long _phaseSaveMsTotal;
    private long _phaseToolResultCount;
    private long _phaseToolResultHandlingMsTotal;
    private long _phaseReadLoopBusyMsTotal;
    // Снапшот последнего снятия дельты (тоже под _lock)
    private long _phaseTakenSaveCount;
    private long _phaseTakenSaveMs;
    private long _phaseTakenToolResultCount;
    private long _phaseTakenToolResultMs;
    private long _phaseTakenReadLoopMs;
    // Снятие дельты счётчиков очереди (H1) — тот же порядок, что у остальных: снапшот
    // последнего снятия живёт с сессией
    private long _phaseTakenQueueRequests;
    private long _phaseTakenQueueWrites;

    // Учёт одной обработки сообщения read-loop'ом (CP2-00): ms — синхронная часть разбора,
    // toolResult — было ли сообщение ToolResultMessage. Зовёт TurnCompletion.
    internal void RecordReadLoopMessage(long ms, bool toolResult)
    {
        lock (_lock)
        {
            _phaseReadLoopBusyMsTotal += ms;
            if (toolResult)
            {
                _phaseToolResultCount++;
                _phaseToolResultHandlingMsTotal += ms;
            }
        }
    }

    // Дельта метрик записи с последнего снятия (CP2-00): снимается в turn/completed,
    // снапшот для следующего снятия — под тем же локом.
    internal TurnWritePhaseStats TakeWritePhaseDelta()
    {
        lock (_lock)
        {
            var stats = new TurnWritePhaseStats(
                SaveCount: checked((int)(_phaseSaveCount - _phaseTakenSaveCount)),
                SaveMsTotal: _phaseSaveMsTotal - _phaseTakenSaveMs,
                ToolResultCount: checked((int)(_phaseToolResultCount - _phaseTakenToolResultCount)),
                ToolResultHandlingMsTotal: _phaseToolResultHandlingMsTotal - _phaseTakenToolResultMs,
                ReadLoopBusyMsTotal: _phaseReadLoopBusyMsTotal - _phaseTakenReadLoopMs,
                // Метрики разреза H1: запросы и попытки записей очереди за ход. Счётчики
                // самой очереди межпотоковые (Interlocked), снятие дельты — под тем же локом
                QueueRequestCount: checked((int)(_writeQueue.RequestCount - _phaseTakenQueueRequests)),
                QueueWriteCount: checked((int)(_writeQueue.WriteCount - _phaseTakenQueueWrites)));
            _phaseTakenSaveCount = _phaseSaveCount;
            _phaseTakenSaveMs = _phaseSaveMsTotal;
            _phaseTakenToolResultCount = _phaseToolResultCount;
            _phaseTakenToolResultMs = _phaseToolResultHandlingMsTotal;
            _phaseTakenReadLoopMs = _phaseReadLoopBusyMsTotal;
            _phaseTakenQueueRequests = _writeQueue.RequestCount;
            _phaseTakenQueueWrites = _writeQueue.WriteCount;
            return stats;
        }
    }

    // snapshotCoalesceMs — окно коалесцирования горячих снимков (History:SnapshotCoalesceMs,
    // дефолт и диапазон — у SessionHistoryWriteQueue; значение ЖДЁТ РЕШЕНИЯ АНДРЕЯ).
    // lagLog — журнал метрик разреза (null — тесты и вызовы без конфига: очередь работает,
    // метрик не пишет).
    public TurnAccumulator(List<StoredMessage> history, string? saveKey = null,
        int snapshotCoalesceMs = SessionHistoryWriteQueue.DefaultCoalesceMs,
        HistoryWriteLagLog? lagLog = null)
    {
        _history = history;
        _saveKey = saveKey;
        _writeQueue = new SessionHistoryWriteQueue(
            () => SaveKey, GetAll, _saveLock,
            // Учёт физической записи очереди — в те же счётчики CP2-00 и под тем же локом:
            // consumer'ы живут на thread pool, дельта читается под _lock
            ms => { lock (_lock) { _phaseSaveCount++; _phaseSaveMsTotal += ms; } },
            lagLog, snapshotCoalesceMs);
    }

    // Ключ, под которым история пишется СЕЙЧАС. Нужен в момент system/init: к этой секунде
    // ClaudeSession уже переписал Session.ClaudeSessionId на пришедший от CLI, и прежний
    // (подготовленный) csid живёт только здесь — по нему страховка ветвления опознаёт
    // осиротевшую пару «транскрипт + история» (SessionManager.OnMessageAsync).
    public string? SaveKey
    {
        get { lock (_lock) return _saveKey; }
    }

    public void SetSaveKey(string claudeSessionId)
    {
        lock (_lock) _saveKey = claudeSessionId;
    }

    // Чат удалён: снапшоты больше не пишем — финализация прогона, доигрывающаяся после
    // удаления (drain сабагентов, поздние tool_result), пересоздавала бы history.json.
    // H2: синхронная часть — ключ в null + отмена не начатых запросов очереди; «дождаться
    // активной записи» — MarkDeletedAsync (барьер, выполняется после активного batch'а).
    public void MarkDeleted()
    {
        lock (_lock) _saveKey = null;
        _writeQueue.CancelPending();
    }

    // H2: полное удаление с Awaitable-исходом для ChatDeletion.DeleteAsync: после await
    // активная запись завершена, ключ null, поздних записей нет — только тогда идёт
    // удаление файлов истории
    public async Task MarkDeletedAsync(ChatHistoryService svc)
    {
        MarkDeleted();
        await _writeQueue.BarrierAsync(svc);
    }

    // Персона текущего хода: её id пишется в text-сообщения истории (авторство реплик).
    // Обновляется перед каждым ходом — после смены собеседника новые реплики получают
    // новую персону, а старые сохраняют прежнюю.
    private string? _personaId;
    public void SetPersona(string? personaId)
    {
        lock (_lock) _personaId = personaId;
    }

    // senderUserId (S2a-6a) — человек-автор сообщения: пишется в StoredUserMessage как есть,
    // что донёс вызывающий (по образцу senderPersonaId); без него — null, поле в JSON не встаёт.
    // senderChatName — имя чата-отправителя (подпись карточки, когда персоны нет): запись
    // хранит его, как живая лента и карточка очереди — иначе после перезагрузки тот же пост
    // терял подпись.
    // Две точки входа в AddUserMessage — и только одна из них производственная:
    //  • OnAcceptedUserMessage — приём реплики любого канала (хаб, прямой REST, ход агента
    //    через chats_send, уточнение идущего хода): метка доставки приходит СНАРУКИ обязательным
    //    параметром (единственный источник числа и для записи истории, и для live-баллона).
    //    Производственные вызовы — TurnIntake.RecordAcceptedUserMessageAsync (обычный приём)
    //    и TurnIntake.RecordSteerUserMessageAsync (уточнение идущего хода, mid-turn steering).
    //    Фолбэка «время записи» здесь нет: второй метки, по которой снимок не опознал бы живую
    //    реплику (дефект 2b9a5252), из этого вызова появиться не может.
    //  • OnUserMessage — internal, зовётся только из тестов (готовка состояния
    //    аккумулятора): из производственного кода вызова нет ни одного. Метку он ставит
    //    сам, по моменту записи, — тем и не пригоден для проде: это ровно тот второй
    //    источник метки, который закрывал дефект 2b9a5252.
    // Подпись чата-отправителя в обеих сигнатурах стоит на одном месте (после senderOrigin,
    // перед staffNote) — позиционные вызовы получают одно и то же поле.
    // Возврат добавленной записи — для отката RemoveUserMessage: caller (точка приёма
    // уточнения) снимает её из памяти, если снимок не записался (W2-INTAKE/W3-REGRESS).
    public StoredUserMessage OnAcceptedUserMessage(string text, IReadOnlyList<string> attachedPaths, long timestamp,
        bool viaAgent = false, string? senderPersonaId = null, bool systemDirective = false,
        bool auto = false, string? senderOrigin = null, string? senderChatName = null,
        string? staffNote = null, string? senderUserId = null)
        => AddUserMessage(text, attachedPaths, timestamp, viaAgent, senderPersonaId, systemDirective,
            auto, senderOrigin, senderChatName, staffNote, senderUserId);

    internal StoredUserMessage OnUserMessage(string text, IReadOnlyList<string> attachedPaths, bool viaAgent = false,
        string? senderPersonaId = null, bool systemDirective = false, bool auto = false,
        string? senderOrigin = null, string? senderChatName = null, string? staffNote = null,
        string? senderUserId = null)
        => AddUserMessage(text, attachedPaths, NowMs(), viaAgent, senderPersonaId, systemDirective,
            auto, senderOrigin, senderChatName, staffNote, senderUserId);

    private StoredUserMessage AddUserMessage(string text, IReadOnlyList<string> attachedPaths, long timestamp,
        bool viaAgent, string? senderPersonaId, bool systemDirective, bool auto,
        string? senderOrigin, string? senderChatName, string? staffNote, string? senderUserId)
    {
        lock (_lock)
        {
            var stored = new StoredUserMessage(text, attachedPaths.Count > 0 ? [.. attachedPaths] : null,
                viaAgent ? true : null, senderPersonaId, systemDirective ? true : null, auto ? true : null,
                senderOrigin, senderChatName: senderChatName, staffNote: staffNote, timestamp: timestamp, senderUserId: senderUserId);
            _currentTurn.Add(stored);
            return stored;
        }
    }

    // Откат реплики, чей снимок не записался (W2-INTAKE): приём уточнения пишет её в текущий
    // ход ДО снимка, а replay потом запишет заново — без отката в памяти остался бы дубль.
    // Удаление по экземпляру, не по равенству: две одинаковые реплики (два одновременных
    // уточнения одним текстом) не должны снимать одна другую.
    public bool RemoveUserMessage(StoredUserMessage message)
    {
        lock (_lock)
        {
            var idx = _currentTurn.FindIndex(m => ReferenceEquals(m, message));
            if (idx < 0) return false;
            _currentTurn.RemoveAt(idx);
            return true;
        }
    }

    // Снимок промпта хода записан — привязываем его к сообщению, которым ход начался
    // (кнопка «какой промпт ушёл» живёт под этим постом). Сообщения может не быть:
    // продолжение цикла «до готово» идёт без нового сообщения человека — тогда снимок
    // остаётся на диске, но кнопки под постом не будет.
    public void SetPromptSnapshot(string snapshotId)
    {
        lock (_lock)
        {
            for (var i = _currentTurn.Count - 1; i >= 0; i--)
                if (_currentTurn[i] is StoredUserMessage user)
                {
                    user.PromptSnapshotId = snapshotId;
                    return;
                }
        }
    }

    public void OnSessionStarted(string model, string mode, TurnWorktreeInfo? worktree = null)
    {
        lock (_lock) _currentTurn.Add(new StoredSessionStartedMessage(model, mode, worktree));
    }

    // Время начала накопления текстового поста (Unix-мс UTC). Берём момент ПЕРВОЙ дельты,
    // а не флаша: пост «написан» тогда, когда ассистент начал его писать, а флаш может
    // случиться сильно позже — на первом же вызове инструмента.
    private long? _textBufStartedAt;

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public void OnTextDelta(string text)
    {
        lock (_lock)
        {
            _textBufStartedAt ??= NowMs();
            _textBuf.Append(text);
        }
    }

    public void OnThinkingDelta(string text)
    {
        lock (_lock) _thinkingBuf.Append(text);
    }

    public void OnToolUse(string id, string name, object? input, string? parentToolUseId = null, long? startedAt = null)
    {
        lock (_lock)
        {
            FlushBuffers();
            // Дедуп: ранняя карточка из стрима (пустой input) + финальный assistant с тем же id → обновляем, не дублируем.
            // Старт тоже сдвигается на финальный: ранняя карточка приходит в начале стрима
            // аргументов, а выполняться инструмент начнёт только после него
            // Фактический старт уже пришёл — его не трогаем: финальный tool_use бывает и позже него
            if (_pendingTools.TryGetValue(id, out var existing))
            {
                existing.Input = input;
                if (startedAt is not null && existing.Started != true) existing.StartedAt = startedAt;
                return;
            }
            var msg = new StoredToolUseMessage { Id = id, Name = name, Input = input, ParentToolUseId = parentToolUseId, StartedAt = startedAt };
            // Старт MCP-вызова обогнал саму карточку (OnExternalToolStarted)
            if (_unannouncedStarts.TryGetValue(id, out var early))
            {
                msg.StartedAt = early;
                msg.Started = true;
            }
            _pendingTools[id] = msg;
            _currentTurn.Add(msg);
        }
    }

    // Текст/thinking сабагента приходят целыми блоками (не дельтами) — сразу отдельными
    // записями. FlushBuffers обязателен: live-редьюсер в этот момент «разрезает» накапливаемый
    // текст основного агента, история должна повторить тот же порядок элементов.
    public void OnAgentText(string parentToolUseId, string text)
    {
        lock (_lock)
        {
            FlushBuffers();
            _currentTurn.Add(new StoredTextMessage(text, null, parentToolUseId, timestamp: NowMs()));
        }
    }

    public void OnAgentThinking(string parentToolUseId, string text)
    {
        lock (_lock)
        {
            FlushBuffers();
            _currentTurn.Add(new StoredThinkingMessage(text, parentToolUseId));
        }
    }

    public void OnToolResult(string toolUseId, string content, bool isError, long? finishedAt = null)
    {
        lock (_lock)
        {
            if (FindTool(toolUseId) is { } msg)
            {
                msg.Result = content;
                msg.IsError = isError;
                msg.FinishedAt = finishedAt;
            }
        }
    }

    // Фактический старт выполнения (task_started CLI) — сдвигает отсчёт таймера карточки.
    // Результат уже есть — старт опоздал (гонка событий), длительность не трогаем
    public void OnToolStarted(string toolUseId, long startedAt)
    {
        lock (_lock)
        {
            if (FindTool(toolUseId) is { Result: null } msg)
            {
                msg.StartedAt = startedAt;
                msg.Started = true;
            }
        }
    }

    // Фактический старт, пришедший мимо пампа CLI: MCP-инструмент с прогрессом (run_tests,
    // build, start_stand) сообщает о нём сам из HTTP-запроса tools/call, и тот может обогнать
    // и разбор tool_use из stdout, и его рассылку в ленту — тогда клиент выбросил бы старт
    // неизвестной карточки и ждал бы его до результата. Поэтому событие уходит сразу, только
    // если карточка уже в ленте (OnToolAnnounced); иначе старт ждёт её анонса, и SessionManager
    // шлёт его следом за tool_use. Решение под тем же локом, что и анонс, — окна между ними нет.
    // true — слать tool_started сейчас; false — отложен либо опоздал (результат уже есть)
    public bool OnExternalToolStarted(string toolUseId, long startedAt)
    {
        lock (_lock)
        {
            var msg = FindTool(toolUseId);
            if (msg is { Result: not null }) return false;
            if (msg is not null)
            {
                msg.StartedAt = startedAt;
                msg.Started = true;
                // Карточка прошлого хода (уже в _history) в ленте заведомо есть
                if (_announcedTools.Contains(toolUseId) || !_pendingTools.ContainsKey(toolUseId)) return true;
            }
            // Потолок — от вызовов с id, карточка которых так и не придёт
            if (_unannouncedStarts.Count < MaxUnannouncedStarts) _unannouncedStarts[toolUseId] = startedAt;
            return false;
        }
    }

    // tool_use ушёл в ленту. Возвращает отложенный старт, который теперь можно слать следом
    public long? OnToolAnnounced(string toolUseId)
    {
        lock (_lock)
        {
            _announcedTools.Add(toolUseId);
            return _unannouncedStarts.Remove(toolUseId, out var startedAt) ? startedAt : null;
        }
    }

    private const int MaxUnannouncedStarts = 64;
    // Карточки хода, уже ушедшие в ленту, и старты, ждущие анонса своей карточки
    private readonly HashSet<string> _announcedTools = [];
    private readonly Dictionary<string, long> _unannouncedStarts = [];

    // Этапы и итоговые счётчики долгого инструмента (run_tests): снимок целиком заменяет
    // прежний (правило — ApplyToolStages). Ищется и в _history: прогон, оборванный вместе с
    // ходом, дописывает этапы уже после конца хода.
    // false — вызова нет (чужой toolUseId, потерянный tool_use)
    public bool OnToolStages(string toolUseId, IReadOnlyList<ToolStage> stages, ToolRunTotals? totals)
    {
        lock (_lock)
        {
            if (FindTool(toolUseId) is not { } msg) return false;
            ApplyToolStages(msg, stages, totals);
            return true;
        }
    }

    // Слияние снимка этапов в карточку вызова — общее для аккумулятора и правки истории на
    // диске. Финальный снимок (итог есть либо последний этап закрыт) не перетирается поздним
    // живым: события уходят fire-and-forget и могут обогнать друг друга, а живой снимок
    // вернул бы «✓ сборка» вместо «✕ сборка». Итог, однажды записанный, не стирается
    internal static void ApplyToolStages(StoredToolUseMessage msg, IReadOnlyList<ToolStage> stages, ToolRunTotals? totals)
    {
        if (IsFinalStages(msg.Stages, msg.Totals) && !IsFinalStages(stages, totals)) return;
        msg.Stages = [.. stages];
        if (totals is not null) msg.Totals = totals;
    }

    // Живой снимок всегда держит последний этап открытым (Advance закрывает прежний и
    // открывает следующий); закрывает его только конец прогона
    private static bool IsFinalStages(IReadOnlyList<ToolStage>? stages, ToolRunTotals? totals) =>
        totals is not null || stages is [.., { EndedAt: not null }];

    // Вызывать только под _lock. Сначала текущий ход; инструмент, завершившийся после конца
    // хода (дочерний вызов доживающего фонового агента), уже уплыл в _history — ищем там,
    // иначе после перезагрузки карточка крутила бы спиннер вечно
    private StoredToolUseMessage? FindTool(string toolUseId)
    {
        if (_pendingTools.TryGetValue(toolUseId, out var msg)) return msg;
        for (var i = _history.Count - 1; i >= 0; i--)
            if (_history[i] is StoredToolUseMessage h && h.Id == toolUseId)
                return h;
        return null;
    }

    // Завершение фоновых агентов (bg_agent_done): помечаем их tool_use — единственный
    // признак «ответ готов» для карточек с квитанцией фонового запуска
    public void OnBgAgentsDone(IReadOnlyList<string> toolUseIds)
    {
        lock (_lock)
        {
            foreach (var id in toolUseIds)
            {
                if (_pendingTools.TryGetValue(id, out var msg))
                {
                    msg.BgDone = true;
                    continue;
                }
                for (var i = _history.Count - 1; i >= 0; i--)
                    if (_history[i] is StoredToolUseMessage h && h.Id == id)
                    {
                        h.BgDone = true;
                        break;
                    }
            }
        }
    }

    // Последний снапшот прогресса workflow — upsert по ToolUseId прямо в _history
    // (событие внеходовое: тики приходят и после конца хода)
    public void OnWorkflowProgress(string toolUseId, bool isDone, IReadOnlyList<WorkflowAgentDto> agents)
    {
        lock (_lock)
        {
            foreach (var m in _history)
                if (m is StoredWorkflowProgressMessage exists && exists.ToolUseId == toolUseId)
                {
                    exists.IsDone = isDone;
                    exists.Agents = agents;
                    return;
                }
            _history.Add(new StoredWorkflowProgressMessage { ToolUseId = toolUseId, IsDone = isDone, Agents = agents });
        }
    }

    public void OnFileChanged(string path, int added, int removed, bool external = false)
    {
        lock (_lock)
        {
            // Правка ИЗВНЕ (человек, форматтер, соседний чат, фоновый агент — атрибуция в
            // TurnFileWatcher) прилетает асинхронно и может застать ход посреди поста. Сбросить
            // ради неё текстовый буфер значило бы разрезать ответ надвое: обрубок, чужая строка,
            // продолжение отдельным пузырём. Живая лента такую строку постом не разрезает
            // (chatReducer.openBlockIndex), поэтому и здесь запись откладывается и выкладывается
            // ПОСЛЕ текста — при ближайшем flush'е. Правка самого хода (external=false) идёт по
            // старому пути: она следует за своим tool_use, где текст и так уже разрезан.
            var defer = external && _textBuf.Length > 0;
            if (!defer) FlushBuffers();
            var target = defer ? _outOfTurn : _currentTurn;
            // Дедуп за ход: повторная правка того же файла обновляет существующую строку
            // (дельты суммируем), а не плодит новую — иначе командные ходы (OmO, workflow)
            // спамят ленту десятками строк по одним и тем же файлам. External — по И: если
            // хоть один вклад был от модели этого чата, строка в целом не «чужая».
            // Ищем в обоих списках: строка по этому пути могла осесть как в ходе, так и в
            // отложенных — иначе дедуп разъехался бы с клиентским (тот ищет по всей ленте хода).
            if (TryMergeFileChange(_currentTurn, path, added, removed, external)) return;
            if (TryMergeFileChange(_outOfTurn, path, added, removed, external)) return;
            target.Add(new StoredFileChangedMessage(path, added, removed, external));
        }
    }

    // Слить правку в уже существующую строку того же файла (вызывать только под _lock).
    private static bool TryMergeFileChange(List<StoredMessage> list, string path, int added, int removed, bool external)
    {
        for (var i = list.Count - 1; i >= 0; i--)
        {
            if (list[i] is StoredFileChangedMessage prev && prev.Path == path)
            {
                list[i] = new StoredFileChangedMessage(path, prev.Added + added, prev.Removed + removed,
                    prev.External && external);
                return true;
            }
        }
        return false;
    }

    public void OnCompactBoundary(string trigger, int? preTokens, int? postTokens)
    {
        lock (_lock)
        {
            FlushBuffers();
            _currentTurn.Add(new StoredCompactBoundaryMessage(trigger, preTokens, postTokens));
        }
    }

    // Пометка «Ответила …» при автоподмене модели фолбэком уровня 2 (сторонний
    // провайдер с моделью-эквивалентом). Уровень 1 (ротация подписок) модель не
    // трогает — пилюля там не нужна. PreviousModel — модель последнего session_started
    // этого хода (провалившаяся попытка успела его прислать). null — пометки не
    // пишем: в начале чата session_started ещё нет, и без PreviousModel пилюля в
    // истории врала бы («Ответила X — была Y»), а Y неизвестна.
    // details — сырой текст погашенной подменой ошибки провайдера: красной карточки в
    // ленте нет (ход состоялся на другой модели), текст живёт «Подробностями» внутри
    // самой пометки и обязан пережить F5 — поэтому пишем его в историю.
    public void OnModelSwitched(string model, string? previousModel, string? reason,
        string? details = null)
    {
        if (previousModel is null) return;
        lock (_lock)
        {
            FlushBuffers();
            _currentTurn.Add(new StoredModelSwitchedMessage
            {
                Model = model,
                PreviousModel = previousModel,
                Reason = reason,
                Details = details,
            });
        }
    }

    // Последняя модель session_started этого хода: точка сравнения для пометки
    // «Ответила …» в OnModelSwitched. Обход — от хвоста текущего хода вглубь истории:
    // session_started предыдущего хода к моменту следующей подмены ещё актуален
    // (модель не менялась между попытками, если не было другой подмены).
    public string? LastStartedModel()
    {
        lock (_lock)
        {
            for (var i = _currentTurn.Count - 1; i >= 0; i--)
                if (_currentTurn[i] is StoredSessionStartedMessage s && !string.IsNullOrEmpty(s.Model))
                    return s.Model;
            for (var i = _history.Count - 1; i >= 0; i--)
                if (_history[i] is StoredSessionStartedMessage s && !string.IsNullOrEmpty(s.Model))
                    return s.Model;
        }
        return null;
    }

    public void OnAskQuestion(string toolUseId, object? input)
    {
        lock (_lock)
        {
            FlushBuffers();
            var msg = new StoredAskQuestionMessage { ToolUseId = toolUseId, Input = input };
            _pendingQuestions[toolUseId] = msg;
            _currentTurn.Add(msg);
        }
    }

    public void OnQuestionAnswered(string toolUseId, object? answers)
    {
        lock (_lock)
        {
            if (_pendingQuestions.TryGetValue(toolUseId, out var msg)) { msg.Resolved = true; msg.Answers = answers; }
        }
    }

    public void OnPlanReview(string requestId, string plan)
    {
        lock (_lock)
        {
            FlushBuffers();
            var msg = new StoredPlanReviewMessage { RequestId = requestId, Plan = plan };
            _pendingPlans[requestId] = msg;
            _currentTurn.Add(msg);
        }
    }

    public void OnPlanResolved(string requestId, bool approved, string? feedback)
    {
        lock (_lock)
        {
            if (_pendingPlans.TryGetValue(requestId, out var msg)) { msg.Resolved = true; msg.Approved = approved; msg.Feedback = feedback; }
        }
    }

    // Карточка плана «Командной реализации» (Э2): публикуется бэкендом, а не CLI.
    public void OnTeamPlan(Models.TeamImplementPlan plan)
    {
        lock (_lock)
        {
            FlushBuffers();
            // PersonaId (Э8) — автор карточки на момент публикации: планировщик. Пишем в
            // stored-слой, чтобы шапка «аватар + имя» жила и после рестарта, и после смены
            // координатора (тот менять историю не должен).
            _currentTurn.Add(new StoredTeamPlanMessage
            {
                PlanId = plan.Id,
                Plan = plan,
                PersonaId = plan.PlannerPersonaId,
            });
        }
    }

    // Правка/решение по карточке плана. В отличие от plan_review ищем по ВСЕЙ истории:
    // карточка ждёт человека дольше хода, а pending-словари чистятся на границе хода
    // (FlushAsync). Возвращает false, если карточки с таким id нет.
    public bool OnTeamPlanUpdated(string planId, Models.TeamImplementPlan plan, bool? approved)
    {
        lock (_lock)
        {
            var card = _currentTurn.Concat(_history).OfType<StoredTeamPlanMessage>()
                .LastOrDefault(m => m.PlanId == planId);
            if (card is null) return false;
            card.Plan = plan;
            if (approved is not null) { card.Resolved = true; card.Approved = approved; }
            return true;
        }
    }

    // Погасить карточку плана как ЗАМЕНЁННУЮ новой версией (перепланирование по правке
    // человека или clarify): не решение «отменено», а устаревание — фронт по SupersededBy
    // рисует её иначе. Идемпотентна: уже разрешённую карточку не трогает.
    // false — карточки с таким id нет либо она уже разрешена.
    public bool OnTeamPlanSuperseded(string planId, int supersededByVersion)
    {
        lock (_lock)
        {
            var card = _currentTurn.Concat(_history).OfType<StoredTeamPlanMessage>()
                .LastOrDefault(m => m.PlanId == planId && !m.Resolved);
            if (card is null) return false;
            card.Resolved = true;
            card.Approved = false;
            card.SupersededBy = supersededByVersion;
            return true;
        }
    }

    // Карточка плана по id — источник правды при ответе хаба (правка исполнителя приходит
    // после рестарта сервера, когда состояние есть только в истории).
    public Models.TeamImplementPlan? FindTeamPlan(string planId)
    {
        lock (_lock)
            return _currentTurn.Concat(_history).OfType<StoredTeamPlanMessage>()
                .LastOrDefault(m => m.PlanId == planId && !m.Resolved)?.Plan;
    }

    // План независимо от того, разрешена ли карточка (Э4): после «Запустить» карточка
    // Resolved, а автономный цикл волн ходит по этому же плану — раздаёт остаток и правит
    // счётчик попыток под-задач.
    public Models.TeamImplementPlan? FindTeamPlanAny(string planId)
    {
        lock (_lock)
            return _currentTurn.Concat(_history).OfType<StoredTeamPlanMessage>()
                .LastOrDefault(m => m.PlanId == planId)?.Plan;
    }

    // Карточка остановки (Э4): публикуется бэкендом, как карточка плана.
    public void OnTeamEscalation(Models.TeamEscalation escalation)
    {
        lock (_lock)
        {
            FlushBuffers();
            _currentTurn.Add(new StoredTeamEscalationMessage
            {
                EscalationId = escalation.Id,
                Escalation = escalation,
            });
        }
    }

    // Решение человека по карточке остановки. Ищем по всей истории — карточка ждёт человека
    // дольше хода. false — карточки с таким id нет либо она уже разрешена.
    public bool OnTeamEscalationResolved(string escalationId, string? actionId)
    {
        lock (_lock)
        {
            var card = _currentTurn.Concat(_history).OfType<StoredTeamEscalationMessage>()
                .LastOrDefault(m => m.EscalationId == escalationId);
            if (card is null || card.Escalation.Resolved) return false;
            card.Escalation.Resolved = true;
            card.Escalation.ChosenActionId = actionId;
            return true;
        }
    }

    // Отметить отправленное повторное напоминание по карточке (сторож ожидания
    // TeamWaveService): счётчик живёт на карточке, чтобы переживать рестарт. false —
    // карточки нет либо она уже закрыта человеком (напоминать больше не о чем).
    public bool OnTeamEscalationReminded(string escalationId)
    {
        lock (_lock)
        {
            var card = _currentTurn.Concat(_history).OfType<StoredTeamEscalationMessage>()
                .LastOrDefault(m => m.EscalationId == escalationId);
            if (card is null || card.Escalation.Resolved) return false;
            card.Escalation.RemindersSent++;
            card.Escalation.LastReminderAt = DateTime.UtcNow;
            return true;
        }
    }

    public Models.TeamEscalation? FindTeamEscalation(string escalationId)
    {
        lock (_lock)
            return _currentTurn.Concat(_history).OfType<StoredTeamEscalationMessage>()
                .LastOrDefault(m => m.EscalationId == escalationId)?.Escalation;
    }

    // transcriptTailUuid — точный якорь границы хода для ветвления чата: uuid последней
    // записи транскрипта CLI, снятый вызывающим на конце хода (см.
    // StoredResultMessage.TranscriptTailUuid). null — не прочитался, чат остаётся на
    // текстовом сопоставлении.
    public async Task OnResultAsync(string subtype, long durationMs, int numTurns,
        UsageInfo? usage, double? totalCostUsd, string? apiErrorStatus, IReadOnlyList<string>? permissionDenials, ChatHistoryService svc,
        int? contextTokens = null, string? usageModel = null, long? durationApiMs = null,
        string? transcriptTailUuid = null, PromptCacheState? promptCache = null)
    {
        lock (_lock)
        {
            FlushBuffers(final: true);
            // Модель хода известна только сейчас (её несёт result), а посты этого хода уже
            // созданы — проставляем задним числом. Сабагентские тексты (ParentToolUseId)
            // пропускаем: они могли идти другой моделью, и UsageModel про них не говорит.
            foreach (var m in _currentTurn)
                if (m is StoredTextMessage t && t.ParentToolUseId is null && t.Model is null)
                    t.Model = usageModel;
            _currentTurn.Add(new StoredResultMessage(subtype, durationMs, numTurns, usage, totalCostUsd, apiErrorStatus, permissionDenials, contextTokens, durationApiMs)
                { TranscriptTailUuid = transcriptTailUuid, PromptCache = promptCache });
        }
        await FlushAsync(svc);
    }

    // text — человекочитаемая формулировка сбоя (Services/Llm/TurnFailureText), details —
    // сырой технический текст (ответ CLI, ex.Message): в карточке он под «Подробностями».
    public async Task OnErrorAsync(string text, ChatHistoryService svc, string? details = null, string? action = null)
    {
        lock (_lock)
        {
            FlushBuffers(final: true);
            _currentTurn.Add(new StoredErrorMessage(text) { Details = details, Action = action, Timestamp = NowMs() });
        }
        await FlushAsync(svc);
    }

    // Ход остановлен человеком: отметка встаёт в текущий ход СЛЕДОМ за тем, что он успел
    // написать (буферы сбрасываем, как на конце хода), — там же, где её ставит живая лента.
    // Ход в историю не закрываем (FlushAsync): фоновые агенты убитого хода ещё могут прислать
    // bg_agent_done/прогресс workflow по своим карточкам. Повторный «Стоп» подряд второй
    // отметки не даёт. false — отметка уже стоит, писать нечего.
    public bool OnUserInterrupted()
    {
        lock (_lock)
        {
            FlushBuffers(final: true);
            var last = _currentTurn.Count > 0 ? _currentTurn[^1]
                : _history.Count > 0 ? _history[^1] : null;
            if (last is StoredInterruptedMessage) return false;
            _currentTurn.Add(new StoredInterruptedMessage(NowMs()));
            return true;
        }
    }

    // Стоимость генерации fal.ai приходит асинхронно (вне хода) — добавляем в историю напрямую.
    // Возвращает false, если запись с таким requestId уже есть (дедуп run_model + get_job_result).
    public bool OnFalCost(string requestId, string? endpointId, double costUsd, double? outputUnits, double? unitPrice)
    {
        lock (_lock)
        {
            bool exists =
                _history.Any(m => m is StoredFalCostMessage f && f.RequestId == requestId) ||
                _currentTurn.Any(m => m is StoredFalCostMessage f && f.RequestId == requestId);
            if (exists) return false;
            _history.Add(new StoredFalCostMessage(requestId, endpointId, costUsd, outputUnits, unitPrice));
            return true;
        }
    }

    // Учёт завершённой glif-генерации приходит синхронно из tool_result — добавляем в историю.
    // Возвращает false, если запись с таким jobId уже есть.
    public bool OnGlifCost(string jobId, string? outputType, int mediaCount, double? credits, string? model)
    {
        lock (_lock)
        {
            bool exists =
                _history.Any(m => m is StoredGlifCostMessage g && g.JobId == jobId) ||
                _currentTurn.Any(m => m is StoredGlifCostMessage g && g.JobId == jobId);
            if (exists) return false;
            _history.Add(new StoredGlifCostMessage(jobId, outputType, mediaCount, credits, model));
            return true;
        }
    }

    // Внеходовая запись (карточка фазы совещания и т.п.) — сразу в _history,
    // минуя текущий ход (как OnFalCost, но без дедупа — он на вызывающей стороне)
    public void Append(StoredMessage message)
    {
        lock (_lock) _history.Add(message);
    }

    // Запись модуля (ADR-019 §2): идёт после того, что ход уже написал. Посреди хода — в ход следом за буферами
    // (как вызов инструмента), иначе она легла бы в _history раньше сообщения человека, которое ход ещё держит в
    // _currentTurn, и после перезагрузки встала бы выше вызвавшего её сообщения. Между ходами — в историю
    public void AppendInTurn(StoredMessage message)
    {
        lock (_lock)
        {
            if (_currentTurn.Count == 0 && _textBuf.Length == 0 && _thinkingBuf.Length == 0)
            {
                _history.Add(message);
                return;
            }
            FlushBuffers();
            _currentTurn.Add(message);
        }
    }

    // Переписать пути вложений в сообщениях пользователя по карте «старый → новый» (снятие
    // приватности переносит файлы, записанные пути должны за ними поехать). Правит элементы
    // массива на месте — сами сообщения init-only. true — что-то изменилось.
    public bool RewriteAttachedPaths(IReadOnlyDictionary<string, string> map)
    {
        lock (_lock) return RewriteAttachedPaths(_history.Concat(_currentTurn).Concat(_outOfTurn), map);
    }

    internal static bool RewriteAttachedPaths(IEnumerable<StoredMessage> messages, IReadOnlyDictionary<string, string> map)
    {
        var changed = false;
        foreach (var m in messages)
        {
            if (m is not StoredUserMessage { AttachedPaths: { } paths }) continue;
            for (var i = 0; i < paths.Length; i++)
                if (map.TryGetValue(paths[i], out var to)) { paths[i] = to; changed = true; }
        }
        return changed;
    }

    // Снапшот: новый список; элементы разделяются (StoredToolUseMessage и карточки
    // вопроса/плана мутируются позже), но их поля — атомарные ссылки/bool,
    // поэтому глубокая копия не нужна.
    public List<StoredMessage> GetAll()
    {
        lock (_lock)
        {
            var result = new List<StoredMessage>(_history.Count + _currentTurn.Count + 2);
            result.AddRange(_history);
            result.AddRange(_currentTurn);
            // Включаем буферизованный текст/думание (ещё не зафиксированный в _currentTurn)
            if (_thinkingBuf.Length > 0)
                result.Add(new StoredThinkingMessage(_thinkingBuf.ToString()));
            // Превью непрокоммиченного хвоста — от полного сырого текста хода (см. _teamRawText),
            // иначе снимок посреди хода показал бы половину маркера, которую итоговый FlushBuffers
            // потом всё равно скроет/довырежет
            if (_textBuf.Length > 0)
            {
                var raw = _teamRawText.ToString() + _textBuf;
                var safe = TeamProtocolMarkers.TrimUnresolvedMarkerOpen(TeamProtocolMarkers.StripTeamProtocolMarkers(raw));
                // Пусто после стрижки (ход отвечает одним маркером — напр. `<no-reply/>`) —
                // поста нет: тот же гард, что в FlushBuffers, иначе снимок посреди хода
                // записал бы в историю пузырь из одних пробелов.
                if (safe.Length > _teamShownLength && safe.Trim().Length > 0)
                    result.Add(new StoredTextMessage(safe[_teamShownLength..], _personaId,
                        timestamp: _textBufStartedAt ?? NowMs()));
            }
            // Придержанные внеходовые строки — после текста, как их покажет и flush: иначе
            // снимок посреди хода (он же history.json при рестарте) их бы просто потерял
            result.AddRange(_outOfTurn);
            return result;
        }
    }

    // Горячий снимок (H1): отметить потребность в записи и не ждать диска — read-loop'у
    // tool_result'а и текста сабагента. Consumer очереди возьмёт свежий GetAll() в момент
    // записи и коалесцирует запросы окна в одну физическую запись; returned Task
    // резолвится при записи (fault'ится при её сбое) — горячим вызывающим он не нужен.
    public Task ScheduleSnapshot(ChatHistoryService svc) => _writeQueue.ScheduleSnapshot(svc);

    // Барьер (H2): сохраняет снимок текущего состояния не закрывая ход и ЖДЁТ записи —
    // но теперь через того же consumer'а очереди: гасит окно, поглощает pending-запросы,
    // встаёт за активной записью, резолвится после своей. Await гарантирует «durable»:
    // после него файл содержит все мутации до барьера включительно. В этой точке — редкие
    // обязательные сохранения (compact/ask/plan/workflow-done, финал хода) и вызовы,
    // которым нужен факт «на диске» (W2-INTAKE, внеходовые записи). При key=null —
    // «нечего писать» (чат удалён), немедленный выход без записи.
    public async Task SaveSnapshotAsync(ChatHistoryService svc)
    {
        string? key;
        lock (_lock) key = _saveKey;
        if (key is null) return;
        // Метрика CP2-00 (SaveCount/SaveMsTotal) переносится в callback очереди
        // (_recordWrite): барьерная запись считается там же, где горячие снимки
        await _writeQueue.BarrierAsync(svc);
    }

    // Немедленный сброс последнего состояния (H2): interrupt-маркер и shutdown — ход НЕ
    // закрывается (мутации остаются в _currentTurn, по-прежнему доигрываются фоновые
    // события), но диск получает всё последнее. Тот же барьер очереди, отдельное имя —
    // для читаемости вызывающих.
    public Task FlushPendingAsync(ChatHistoryService svc) => SaveSnapshotAsync(svc);

    // Вызывать только под _lock. final=true — конец хода (OnResultAsync/OnErrorAsync):
    // дальше дельт не будет, поэтому хвост, придержанный TrimUnresolvedMarkerOpen как «вдруг
    // маркер ещё не закрылся», можно просто показать как обычный текст — симметрично тому,
    // что делает живая трансляция на result/error (SessionManager.OnMessageAsync, finalSafe).
    private void FlushBuffers(bool final = false)
    {
        if (_textBuf.Length > 0)
        {
            _teamRawText.Append(_textBuf);
            _textBuf.Clear();
        }
        if (_teamRawText.Length > 0)
        {
            // Маркеры протокола «Командной реализации» (`<team:work>`, `<escalate:*>`,
            // `<team:talk/>`) — внутренняя договорённость координатора с бэкендом, в
            // сохранённой истории им не место (иначе после перезагрузки/reload они снова
            // всплывают в ленте, даже если живая трансляция их уже отфильтровала). Считаем
            // от ВСЕГО _teamRawText — маркер мог открыться до и закрыться ПОСЛЕ вызова
            // инструмента, разъехавшись между несколькими FlushBuffers.
            var raw = _teamRawText.ToString();
            var safe = final
                ? TeamProtocolMarkers.StripTeamProtocolMarkers(raw)
                : TeamProtocolMarkers.TrimUnresolvedMarkerOpen(TeamProtocolMarkers.StripTeamProtocolMarkers(raw));
            // Гард пустого хода (B4 доклада о задаче): ответ ровно маркером (`<no-reply/>`,
            // `<team:talk/>`) после стрижки оставляет пустую строку или один перевод строки —
            // записи в истории быть не должно, иначе в ленте всплывёт призрачный пустой пост.
            // Длину показанного не двигаем: придержанные пробелы уйдут вместе с первым
            // настоящим текстом, если он всё-таки появится дальше по ходу.
            if (safe.Length > _teamShownLength && safe.Trim().Length > 0)
            {
                var delta = safe[_teamShownLength..];
                _teamShownLength = safe.Length;
                _currentTurn.Add(new StoredTextMessage(delta, _personaId, timestamp: _textBufStartedAt ?? NowMs()));
                _textBufStartedAt = null;
            }
        }
        if (_thinkingBuf.Length > 0)
        {
            _currentTurn.Add(new StoredThinkingMessage(_thinkingBuf.ToString()));
            _thinkingBuf.Clear();
        }
        // Строки, придержанные ради целостности поста (см. OnFileChanged), встают сразу за ним —
        // ровно там, где их держит живая лента: текст остался единым блоком, строка под ним.
        if (_outOfTurn.Count > 0)
        {
            _currentTurn.AddRange(_outOfTurn);
            _outOfTurn.Clear();
        }
    }

    private async Task FlushAsync(ChatHistoryService svc)
    {
        lock (_lock)
        {
            _history.AddRange(_currentTurn);
            _currentTurn.Clear();
            // Ход закрыт финальным FlushBuffers — список уже пуст; чистим на случай пути,
            // где ход обрывается мимо него (страховка от переезда строки в следующий ход)
            _outOfTurn.Clear();
            _pendingTools.Clear();
            _announcedTools.Clear();
            _unannouncedStarts.Clear();
            _pendingQuestions.Clear();
            _pendingPlans.Clear();
            _teamRawText.Clear();
            _teamShownLength = 0;
        }
        await SaveSnapshotAsync(svc);
    }
}
