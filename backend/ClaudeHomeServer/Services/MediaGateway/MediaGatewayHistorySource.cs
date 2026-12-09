using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.MediaGateway;

// Источник результата истории для прогонов шлюза (ADR-043 §5): задачи площадки идут через
// медиа-шлюз, их результат байтами уходит площадке из шва, а в истории НЕ хранится — ни файла,
// ни превью. Контент площадки у нас не лежит (§5): запись журнала несёт только инсталляцию,
// операцию, модель, время и исход. Реализация шва делает это явным: подбор источника в
// MediaHistoryController по origin.Source == media-gateway попадает сюда и отвечает 410
// no_result («результата в истории и не было»), а не source_disabled («подсистема выключена»).
public sealed class MediaGatewayHistorySource : IMediaHistoryResultSource
{
    public string Source => LocalJobOrigin.SourceMediaGateway;

    public Task<MediaHistoryResolution?> ResolveAsync(MediaHistoryRef reference, int variant, CancellationToken ct) =>
        Task.FromResult<MediaHistoryResolution?>(new MediaHistoryResolution(
            VariantCount: 0, HostPath: null, ContentType: null, Reason: MediaHistoryGoneReason.NoResult));
}
