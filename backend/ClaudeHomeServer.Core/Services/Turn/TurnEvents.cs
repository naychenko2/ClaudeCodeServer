using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Turn;

// Карта событий шины TurnEventBus (подробности — ADR-013). Имя события (const Event) —
// канонический ключ для доки и логов; соответствие кода и таблицы в ADR проверяет
// TurnEventsMapContractTests.
//
// Правило: в UI события НЕ ходят. Дорога к клиенту одна — ServerMessage/OnMessage;
// шина второй не заводит.

// Этап 5, шаг 6: record-тип PromptSection переехал в Core
// (`Core/Services/Turn/IPromptSectionContributor.cs`) — контрибьюторы в чужих
// вертикалях (CodeGraph, Notes, …) ссылаются на Core-DTO, импорт Turn не нужен.

// Этап 5, шаг 7: файл TurnEvents.cs целиком перенесён из вертикали Turn в Core.
// Событие шины — DTO между издателем и подписчиками разных вертикалей; держать его
// внутри одной вертикали значит заставлять всех остальных зависеть от неё.
// Контракты шины (ITurnEventBus/ITurnEvent/ITurnNotification/ITurnFilter/TurnContext)
// уже лежат в Core — события просто отстали от своего контракта.

// prompt/assembling — Filter: цепочка подписчиков собирает секции системного промпта.
// Класс, а не record: Sections — мутируемый вход/выход waterfall (подписчик добавляет свою
// секцию или правит чужую), TurnText — текст хода для recall-провайдеров, Session —
// per-session снимок, который контрибьюторы читают для IsEnabled и BuildAsync, а
// ManifestItems — параллельный выход waterfall'а для F3 «использовано сейчас»:
// контрибьюторы recall-секций добавляют туда айтемы (kind note/memory/team/dossier),
// ClaudeSession после фильтра отдаёт их клиенту одним RecallManifestMessage.
// Слой персоны едет ОТДЕЛЬНОЙ секцией Key="persona-layer" и клеится Combine через
// PersonaSeparator после тела (CLAUDE.md, «Голосовой режим чата»); контрибьюторы
// его НЕ дублируют.
public sealed class PromptAssembling : ITurnFilter
{
    public const string Event = "prompt/assembling";

    public PromptAssembling(TurnContext turn, PromptSessionContext session,
        string? turnText = null,
        IEnumerable<PromptSection>? sections = null,
        IEnumerable<RecallItem>? manifestItems = null)
    {
        Turn = turn;
        Session = session;
        TurnText = turnText;
        Sections = sections is null ? new List<PromptSection>() : new List<PromptSection>(sections);
        ManifestItems = manifestItems is null
            ? new List<RecallItem>()
            : new List<RecallItem>(manifestItems);
    }

    public TurnContext Turn { get; }
    public PromptSessionContext Session { get; }
    public string? TurnText { get; }
    public List<PromptSection> Sections { get; }
    public List<RecallItem> ManifestItems { get; }

    /// <summary>
    /// Длительность сборки (IsEnabled + BuildAsync) каждого сработавшего контрибьютора, мс, по
    /// ключу. Пишет обёртка реестра; фильтры идут по очереди, гонок нет. Для паспорта хода.
    /// </summary>
    public Dictionary<string, long> ContributorTimingsMs { get; } = new(StringComparer.Ordinal);
}

// Этап 1: данные для подписчика снимка промпта (PromptSnapshotStore). Snapshot=null у хода
// без снимков и для подписчиков, которым содержимое не нужно. Phase различает первичную
// запись (Draft) и дозапись состава инструментов из system/init (Tools). На Tools нужен
// уже записанный SnapshotId — иначе дописывать нечего, и событие уходит в пустоту.
public enum PromptSnapshotPhase
{
    Draft,
    Tools,
}

public sealed record PromptSnapshotPayload(
    PromptSnapshotPhase Phase,
    Protocol.PromptSnapshotDraft? Draft = null,
    string? SnapshotId = null,
    IReadOnlyList<string>? ToolNames = null,
    IReadOnlyList<Protocol.McpServerInfo>? McpServers = null);

// prompt/assembled — промпт хода склеен и уходит в процесс; правки уже поздно.
// Snapshot несут ходы, у которых сессия ведёт снимки (этап 1 — переезд PromptSnapshotSink
// и PromptSnapshotToolsSink с полей контекста на шину). Для остальных подписчиков поле
// опциональное и обычно null: подписчик снимков отличает «событие моё» именно по нём.
public sealed record PromptAssembled(
    TurnContext Turn,
    string Prompt,
    IReadOnlyList<string> SectionKeys,
    PromptSnapshotPayload? Snapshot = null) : ITurnNotification
{
    public const string Event = "prompt/assembled";
}

// subagent/completed — сабагент хода завершился. Подписчик: session manager — пишет
// паспорт в SubagentRunLog и взводит side-effects (TruncatedSubagent/TruncatedBgNote),
// по которым политика добиваний отличает обрывок от итога. Этап 1 — переезд
// SubagentRunSink с поля контекста на шину. Не плодить новое переименование в
// turn/completed: иначе side-effects «обрыва посреди хода» ехали бы к самому концу
// хода, и директивы добиваний теряли бы своевременность.
public sealed record SubagentRunCompleted(TurnContext Turn, SubagentRunPassport Passport)
    : ITurnNotification
{
    public const string Event = "subagent/completed";
}

// turn/completed — ход завершился. Outcome — исход паспорта хода (success | failed |
// egress_down | interrupted | cancelled | crashed), ErrorClass — класс ошибки
// (TurnErrorClassifier) у неуспешного исхода; строки, а не enum'ы — чтобы шина не
// зависела от внутренних типов слоя LLM.
//
// Этап 1: Passport добавляется, чтобы подписчик TurnRunLog заменил прямый finally-
// вызов в FallbackLlmSessionAdapter единственной публикацией на шине и сохранил
// контракт «ровно один источник записи». CompactOutcome даёт подписчикам, которым
// достаточно исхода, не зависеть от типа TurnRunPassport.
public sealed record TurnCompleted(
    TurnContext Turn,
    string Outcome,
    string? ErrorClass = null,
    TurnRunPassport? Passport = null) : ITurnNotification
{
    public const string Event = "turn/completed";
}

// session/deleted и session/branched — жизненный цикл чата для подсистем (ADR-019 §2).
// ChatDeletedMessage — событие для фронта, а подсистеме, которая держит своё состояние по
// sessionId (нити редактора картинок), нужен факт на шине. Хода тут нет, поэтому TurnSeq = 0,
// а владелец в Turn.OwnerId — владелец чата (SessionManager.ResolveOwnerId).

// session/deleted — чат удалён (вручную или авто-удалением временного чата); публикуется после
// уборки истории, транскрипта и сохранения реестра. Подписчик сносит своё состояние чата.
public sealed record SessionDeleted(TurnContext Turn) : ITurnNotification
{
    public const string Event = "session/deleted";
}

// session/branched — ветвлением создан новый чат Turn.SessionId от SourceSessionId; history.json
// ветки уже лежит на диске. Подписчик копирует состояние источника под новый id с теми же
// внутренними идентификаторами — записи ленты, скопированные в ветку, продолжают разрешаться.
public sealed record SessionBranched(TurnContext Turn, string SourceSessionId) : ITurnNotification
{
    public const string Event = "session/branched";
}

// turn/human-message-accepted — человек ответил в чате, и его сообщение принято как ход.
// Издатель — приём хода (TurnIntake.SendDirectAsync): после записи актора (NoteTurnActor) и до
// диспетчеризации в CLI, ровно одна публикация на человеческий ход. Фолбэк попыток в неё не
// попадает: он живёт внутри адаптера и новый ход не начинает. Агентские (agentDepth > 0),
// авто- и директивные подачи — не ответ человека, их этот факт не касается.
// Ключи — из хода: Turn.SessionId/OwnerId (per-owner изоляция подписчика, а не «текущий
// пользователь»). TurnSeq — номер хода, который это сообщение начнёт: на приёме его ещё не
// присвоил SubmitTurn (ClaudeSession.cs:3338), поэтому берётся ближайший будущий — +1 к
// последнему отданному прогону (тот же пер-прогона смысл, что у turn/completed). 0 — локальный
// голосовой ход: CLI-прогона нет, та же конвенция «синтетического хода», что у
// SessionEntry.LastTurnSeq. Подписчик — снятие ожидания человека в задачах (FS-E3b).
public sealed record HumanMessageAccepted(TurnContext Turn) : ITurnNotification
{
    public const string Event = "turn/human-message-accepted";
}

// child/stop-signal-marker — тьютор детского чата поставил в ответе маркер стоп-сигнала (KM-B6d).
// Издатель — TurnCompletion (разбор конца хода, ровно одна публикация на ход, маркер из ленты уже
// вырезан); Turn.OwnerId — ребёнок. Текста хода и причины в событии нет намеренно: подписчик
// (ChildStopSignalService, Main) шлёт взрослым уведомление без переписки.
public sealed record ChildStopSignalMarker(TurnContext Turn) : ITurnNotification
{
    public const string Event = "child/stop-signal-marker";
}

// turn/delegator-reaction — ход-реакция постановщика на доклад задачи фичи завершился (Ф1
// orchestrator-guard). Издатель — TurnCompletion (конец хода: здесь есть текст хода и признаки
// входа — entry.ReportReactionTaskId из очереди). Silent — ход закончился без видимого текста:
// ровно маркер молчания (HasNoReplyMarker) или пустота после стрижки маркеров. TaskId — задача,
// по которой поднимался ход-реакция (едет через очередь в QueuedMessage.ReportTaskId).
// [WindowStart, WindowEnd] — границы для проверки «изменение задач фичи за время хода»
// по журналу фичи: постановка хода-реакции в очередь и конец хода (half-open интервал).
// Подписчик (DelegatorReactionSubscriber, Tasks-вертикаль) по нему пишет report_silent.
public sealed record DelegatorReactionCompleted(
    TurnContext Turn, string TaskId, bool Silent, DateTime WindowStart, DateTime WindowEnd)
    : ITurnNotification
{
    public const string Event = "turn/delegator-reaction";
}
