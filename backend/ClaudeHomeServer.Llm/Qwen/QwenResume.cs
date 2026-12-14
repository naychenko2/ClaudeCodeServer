namespace ClaudeHomeServer.Services.Llm.Qwen;

// =================================================================================================
// Восстановление родной сессии движка (фича «Сменные харнессы CCS», шаг H3B; эпик c4946503).
//
// Механизм тега v0.29.10: `--resume <sessionId>` (sessionResume.ts:77-106 — resolveSameRepo-
// TranscriptSession из process-level transcript store; headless.md:309). Резолвится ДО open
// сессии: неизвестный/чужой ID — явный выход движка с кодом FATAL_INPUT_ERROR и текстом
// «Error resuming session: …» (sessionResume.ts:101-105, 115-130), а не тихая новая сессия.
//
// Инварианты H3B (критерий c2):
//  • известный ID восстанавливает родное состояние (историю, в т.ч. порядок блоков после
//    сжатия — transcript хранит compact_boundary);
//  • чужой/неизвестный ID НЕ создаёт новую сессию: провал восстановления — явная ошибка хода,
//    родной ID не сбрасывается и не подменяется, отката «начать заново» нет;
//  • resume применяется к НОВОЙ попытке после известногo native-ID (перезапуск после смерти,
//    смена подписи запуска, первый запуск адаптера после рестарта сервера — ID приходит из
//    закреплённой привязки SessionHarnessBinding.NativeSessionId, H2D).
//
// Оговорка движка (задокументирована в матрице, на H5T): transcript, ставший нечитаемым между
// резолвом и загрузкой, продолжится как новая сессия с warn (threadSession.ts:2044-2050) —
// этот путь адаптер не видит и не контролирует.
// =================================================================================================

internal static class QwenResumePlan
{
    // Resume-ID для НОВОЙ попытки: известный родной ID (in-memory из кадра init либо закреплённый
    // в привязке H2D) → он; null (движок сессию ещё не выдавал) → запуск без --resume.
    // Пустая строка приравнивается к null (fail-closed: --resume с пустым значением движок
    // отвергает отдельной ошибкой — sessionResume.ts:79-87, не заводим заведомо битый запуск).
    public static string? Resolve(string? nativeSessionId) =>
        string.IsNullOrWhiteSpace(nativeSessionId) ? null : nativeSessionId;
}

// Итог классификации смерти прогона: текст для человека + детали для diagnostics (Details
// ErrorMessage — как у эталона: классификатор хода читает Details, человек — текст).
internal sealed record QwenResumeFailure(string Text, string? Details);

internal static class QwenResumeFailureClassifier
{
    // Маркер провала резолва resume в stderr CLI (sessionResume.ts:104:
    // `Error resuming session: ${describeError(error)}`; для --continue — :70).
    public const string ResumeErrorMarker = "Error resuming session";
    public const string ContinueErrorMarker = "No conversation found to continue";

    // Классификация смерти попытки. Возвращает null, если случай общий (для него в сессии
    // остаётся обычная ошибка обрыва): попытка без resume, либо resume-попытка уже увидела
    // init (сессия восстановлена — death после init не про восстановление).
    // Иначе — ЯВНАЯ ошибка восстановления: новая сессия на место проваленной не создаётся
    // (инвариант c2), код выхода и хвост stderr — в Details.
    public static QwenResumeFailure? Classify(
        string? resumeId, bool initSeen, string? stderrTail, int? exitCode)
    {
        if (resumeId is null || initSeen) return null;

        var tail = stderrTail?.Trim();
        var hasMarker = !string.IsNullOrEmpty(tail)
            && (tail.Contains(ResumeErrorMarker, StringComparison.OrdinalIgnoreCase)
                || tail.Contains(ContinueErrorMarker, StringComparison.OrdinalIgnoreCase));

        var exit = $"exit={exitCode?.ToString() ?? "?"}";
        var details = hasMarker
            ? $"{exit} harness=qwen-code resume={resumeId} marker=\"{ResumeErrorMarker}\""
            : $"{exit} harness=qwen-code resume={resumeId} (маркер в stderr не подтверждён)";
        if (!string.IsNullOrEmpty(tail)) details += "\n" + tail;

        var text = hasMarker
            ? "Не удалось восстановить сессию движка (resume) — новая сессия вместо родной не создаётся"
            : "Процесс qwen завершился до начала сессии (попытка восстановления по resume)";
        return new QwenResumeFailure(text, details);
    }
}