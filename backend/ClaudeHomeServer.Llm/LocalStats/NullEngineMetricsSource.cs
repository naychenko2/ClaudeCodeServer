namespace ClaudeHomeServer.Services.Llm;

/// <summary>
/// Заглушка источника метрик для llama-server и Ollama: движки не отдают
/// Prometheus-метрики, поэтому все числовые поля снимка null, а
/// <see cref="EngineSnapshot.Unsupported"/> — перечень скрываемых блоков
/// (<see cref="UnsupportedBlocks"/>), та же семантика, что у
/// LlamaServerMetricsSource.UnsupportedBlocks. Полные адаптеры (собственные
/// метрики llama.cpp/Ollama) — вне этой фичи.
/// </summary>
public sealed class NullEngineMetricsSource : IEngineMetricsSource
{
    // Скрываемые блоки: для заглушки это все блоки vLLM-адаптера — имена полей
    // EngineSnapshot (их читает фронт), а не метрики движка. Тот же набор и порядок,
    // что VllmMetricsSource.CanonicalFields; равенство наборов сторожит тест
    // NullEngineMetricsSource_ReturnsEmptySnapshotWithAllBlocksUnsupported.
    public static readonly string[] UnsupportedBlocks =
    [
        nameof(EngineSnapshot.Running),
        nameof(EngineSnapshot.Waiting),
        nameof(EngineSnapshot.KvUsagePerc),
        nameof(EngineSnapshot.RamTierPerc),
        nameof(EngineSnapshot.PrefixCacheHits),
        nameof(EngineSnapshot.PrefixCacheQueries),
        nameof(EngineSnapshot.Preemptions),
        nameof(EngineSnapshot.GenerationTokens),
        nameof(EngineSnapshot.PromptTokens),
        nameof(EngineSnapshot.DecodeTimeSum),
        nameof(EngineSnapshot.PrefillTimeSum),
        nameof(EngineSnapshot.PrefillKvComputedTokens),
        nameof(EngineSnapshot.RamTierHits),
        nameof(EngineSnapshot.RamTierQueries),
        nameof(EngineSnapshot.InterTokenLatencySum),
        nameof(EngineSnapshot.InterTokenLatencyCount),
        nameof(EngineSnapshot.QueueTimeSum),
    ];

    public Task<EngineSnapshot?> ReadAsync(CancellationToken ct = default)
    {
        var snapshot = new EngineSnapshot
        {
            Unsupported = UnsupportedBlocks,
        };
        return Task.FromResult<EngineSnapshot?>(snapshot);
    }
}
