using System.Text.Json.Nodes;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6L (эпик «Сменные харнессы»): поверхность прогона — единственный вход драйвера.
//
// До H6L RunAllAsync принимал конкретный HarnessCcsStubSurface, а ValidateRow допускал только
// surface=ccs-stub. Живая поверхность (стенд H6E + реальные снимки) не могла пройти ни тем,
// ни другим путём. Теперь драйвер работает с ИНТЕРФЕЙСОМ: рядом живут две реализации —
// заглушка H2B (ccs-stub) и живой стенд (ccs-live). Инвариант «сценарий с CaseIsolation
// запускается только через поверхность CCS» не меняется: изоляция открывается внутри
// реализации, прямой путь (ExecuteCaseDirectAsync) остаётся Rejected.
public interface IHarnessCcsSurface : IAsyncDisposable
{
    /// <summary>Имя поверхности — то, что пишется в строку замера (ccs-stub / ccs-live).
    /// Контракт строки допускает ровно названные здесь поверхности: строки «CLI напрямую»
    /// и любые самодельные метки — отказ.</summary>
    string Name { get; }

    /// <summary>Исполнение одного прогона сценария через поверхность CCS: разворот сида,
    /// изоляция (если заявлена), ход, проверка результата, строка замера.</summary>
    Task<HarnessRunMeasure> RunCaseAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt = 1);

    /// <summary>Прогрев нейтральной задачей: исполняется, не считается (§5).</summary>
    Task WarmupAsync(string series, string runVersion);

    /// <summary>Журнал отказов поверхности (пересечение ключей, чужая версия прогона).</summary>
    IReadOnlyList<string> Rejections { get; }

    /// <summary>Сколько изоляций «версия × серия × сценарий × режим кэша × попытка» открыто
    /// (ключ изоляции — полный ключ прогона HarnessRunLedger.KeyOf) — видимость обхода.</summary>
    int IsolationOpens { get; }
}

/// <summary>
/// Общая машинерия поверхностей: сетевые метрики из трассы прогона (тот же TraceAudit, что у
/// живого дыма и shell-гейта) и RouteProof из журнала шлюза того же прогона. Вынесено из
/// заглушки, чтобы живая поверхность считала эти поля ТЕМ ЖЕ кодом, а не своей копией.
/// </summary>
public static class HarnessCcsRunSupport
{
    /// <summary>Имя артефакта с сырыми fail-closed строками трассы (временная папка прогона
    /// рядом с трассой; в jsonl и git не попадает).</summary>
    public const string RawFailClosedArtifactName = "trace-failclosed-raw.txt";

    /// <summary>Сетевые метрики прогона: трасса читается один раз, полнота проверяется ДО
    /// разбора. Нет трассы → missing; пустой/оборванный/нечитаемый файл → incomplete: все
    /// измеряемые поля null + unknown, строка не объявляется чистой. Полная трасса разбирается
    /// общим TraceAudit; сырые fail-closed строки уходят в отдельный артефакт, в публикуемую
    /// строку — только обезличенные маркеры.</summary>
    public static HarnessRunNetwork NetworkOf(
        IReadOnlyList<string> registered, string provider, string? endpoint, int gatewayPort)
    {
        if (registered.Count == 0) return HarnessRunNetwork.NoTrace(provider, endpoint);

        var lines = new List<string>();
        var completeFiles = 0;
        var incompleteFiles = 0;
        var missingFiles = 0;
        foreach (var path in registered)
        {
            var state = TraceAudit.TryReadTrace(path, out var text);
            if (state == TraceCompleteness.Complete)
            {
                completeFiles++;
                lines.AddRange(TraceAudit.SplitLines(text));
                continue;
            }
            if (state == TraceCompleteness.Incomplete) incompleteFiles++;
            else missingFiles++;
        }
        if (incompleteFiles > 0 || missingFiles > 0 || lines.Count == 0)
        {
            var (status, source) =
                incompleteFiles > 0 ? (HarnessRunNetwork.TraceStatusIncomplete, "trace-incomplete")
                : missingFiles > 0 && completeFiles > 0 ? (HarnessRunNetwork.TraceStatusIncomplete, "trace-partial")
                : missingFiles > 0 ? (HarnessRunNetwork.TraceStatusMissing, "trace-absent")
                : (HarnessRunNetwork.TraceStatusIncomplete, "trace-incomplete");
            return HarnessRunNetwork.UntrustedTrace(provider, endpoint, status, source);
        }

        var audit = TraceAudit.AuditLines(lines, gatewayPort);
        WriteRawFailClosedTargets(registered, audit);
        return HarnessRunNetwork.FromTrace(audit, provider, endpoint, gatewayPort);
    }

    /// <summary>Сырые fail-closed строки трассы (с payload) — в отдельный артефакт временной
    /// папки прогона, не в публикуемый jsonl (C7). Нумерация совпадает с маркерами
    /// `external-attempt#N` строки замера; пишутся ВСЕ попытки в том же порядке.</summary>
    private static void WriteRawFailClosedTargets(IReadOnlyList<string> tracePaths, NetworkAudit audit)
    {
        var records = audit.Attempts
            ?? audit.ExternalTargets.Select(t => new NetworkAttempt(t, null)).ToList();
        var raw = new List<string>();
        for (var i = 0; i < records.Count; i++)
        {
            var record = records[i];
            if (!TraceAudit.IsFailClosedTarget(record.Target)) continue;
            raw.Add($"external-attempt#{i + 1}: {record.RawLine ?? record.Target}");
        }
        if (raw.Count == 0) return;
        string? dir = null;
        foreach (var path in tracePaths)
        {
            dir = Path.GetDirectoryName(path);
            if (!string.IsNullOrEmpty(dir)) break;
        }
        if (string.IsNullOrEmpty(dir)) return;
        try
        {
            File.WriteAllLines(Path.Combine(dir, RawFailClosedArtifactName), raw);
        }
        catch (IOException)
        {
            // Артефакт вспомогательный: его сбой не валит прогон и не меняет строку замера.
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    /// <summary>Proof маршрута из журнала /gw того же прогона: запись kind=request с моделью
    /// маршрута (detail «маршрут «X»»), поставленная заглушкой модели в этом прогоне.</summary>
    public static HarnessRunProof? ProofOf(HarnessJournal journal, string runKey, string routeKey)
    {
        var entry = journal.Snapshot()
            .Where(e => e.Key.Run == runKey && e.Kind == "request")
            .FirstOrDefault(e => e.Detail.Contains("маршрут «", StringComparison.Ordinal));
        var model = entry is null ? null : ModelFromDetail(entry.Detail);
        return model is null ? null : new HarnessRunProof(routeKey, model, "gateway-journal");
    }

    public static string? ModelFromDetail(string detail)
    {
        var at = detail.IndexOf("маршрут «", StringComparison.Ordinal);
        if (at < 0) return null;
        var start = at + "маршрут «".Length;
        var end = detail.IndexOf('»', start);
        return end < 0 ? null : detail[start..end];
    }
}
