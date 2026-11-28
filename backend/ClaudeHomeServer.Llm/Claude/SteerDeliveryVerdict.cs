using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services.Llm.Claude;

// Вердикт доставки уточнения идущего хода (W2-STDIN): итог ОДНОГО эпизода — от записи строк
// в stdin живого прогона до его хвостового result либо до конца окна/смерти прогона.
//
// CompletedIds — id, доказанные хвостовым result И точным uuid в своём resume-транскрипте
// (TranscriptProbe.FindMainTranscriptExact + ContainsUserUuid). Эхо (--replay-user-messages),
// наличие событий хода или сам fact записи в stdin доказательством не являются: эхо — только
// быстрый сигнал «CLI взял строку», он ничего не говорит о том, дошёл ли текст до модели.
// UnprovenIds — id, оставшиеся недоказанными к концу эпизода: хвост без их uuid, истечение
// окна ContinuationStartGrace или смерть прогона.
//
// Одно id не бывает в двух списках; вердикт на эпизод ровно один — поздний повтор no-op.
// Ничего не принималось — вердикта нет (IsEmpty).
//
// Что делать с вердиктом — владение W3-JOURNAL: ClaudeSession сама не ставит Pending и не зовёт
// RestoreSteer, она только считает доставку и публикует вердикт подписчику (OnSteerDelivered).
public sealed record SteerDeliveryVerdict(
    IReadOnlyList<string> CompletedIds,
    IReadOnlyList<string> UnprovenIds,
    SteerTailResult? TailResult)
{
    public bool IsEmpty => CompletedIds.Count == 0 && UnprovenIds.Count == 0;
}

// Разбор хвостового result эпизода — тот же разбор, что у обычного result'а хода (usage,
// дельта накопленного cost-state, приращение duration_api_ms: см. case "result").
//
// Наружу этим ClaudeSession НЕ отвечает: свой ResultMessage primary уже отдал, второй был бы
// дублем хода в ленте и в учёте. Суммирует их в один результат владелец журнала (W3-JOURNAL):
// UsageInfo/TotalCostUsd/DurationMs/NumTurns/DurationApiMs — safe-сумма primary + хвоста,
// ContextTokens/UsageModel/upstream — из последнего фактического результата (этот снимок),
// с fallback на primary. Subtype/ApiErrorStatus хвоста не маскируют ошибку primary.
public sealed record SteerTailResult(
    string Subtype,
    long DurationMs,
    int NumTurns,
    UsageInfo? Usage,
    double? TotalCostUsd,
    string? UsageModel,
    string? ApiErrorStatus,
    long? DurationApiMs,
    int? ContextTokens,
    string? UpstreamProvider,
    string? UpstreamModel);
