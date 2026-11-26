namespace ClaudeHomeServer.Services.Notes;

// Ручная проба маршрута судьи вики (S1): один синтетический вызов места фонового действия
// «wiki-judge» тем же промптом и разбором, что у ночного прохода, — без записи в вики.
//
// Шов живёт в Core, а не прямой ссылкой из контроллера: Main не видит типы вертикали Notes
// (динамический модуль, ReferenceOutputAssembly="false"), а гейт подсистемы структурный — при
// подсистеме Notes, выключенной в конфигурации, Register не зовётся, реализации в DI нет,
// и потребитель держит IWikiJudgeProbe? и отвечает честным 503 с причиной.
public sealed record WikiJudgeProbeResult(
    bool Ok, string? Route, string? Model, decimal? CostUsd, string? Error);

public interface IWikiJudgeProbe
{
    // ownerId — владелец, чьим маршрутом идёт вызов (среда исполнения claude-пути).
    // Исключений наружу нет: отказ модели, пустой или неразобранный ответ — результат
    // с Ok=false и короткой причиной в Error.
    Task<WikiJudgeProbeResult> ProbeAsync(string ownerId, CancellationToken ct = default);
}
