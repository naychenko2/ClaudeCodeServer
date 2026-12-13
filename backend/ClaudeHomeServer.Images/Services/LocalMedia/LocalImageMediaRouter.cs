using System.Collections.Concurrent;
using ClaudeHomeServer.Services.ImageEditor;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Маршрутизатор шва ILocalImageMedia (ADR-044, К5): реализацию выбирает режим поставщика
// (data/local-media-provider.json) НА КАЖДЫЙ вызов — смена режима не требует рестарта.
// comfy → локальный ComfyUI, gateway → медиа-шлюз, off → недоступно.
//
// Звук сюда не ходит: ILocalAudioMedia получает КОНКРЕТНЫЙ LocalImageMediaAdapter и в
// режиме не comfy видит Available=false. Видео — свой маршрутизатор LocalVideoMediaRouter
// (М4): comfy → локальный адаптер, gateway → RemoteVideoMediaAdapter. FacePose/DetectFaces —
// только comfy, иначе «не поддерживается».
//
// Режим читается снимком один раз на вызов: переключение посреди запроса не даёт NRE —
// запрос доигрывает на выбранной реализации, следующий идёт по новому режиму. Тикет
// запоминает, кому поставлена задача, — опрос и отмена доигрывают там же, даже если
// режим уже сменился (иначе задача ComfyUI «пропала» бы в шлюзе и наоборот).
public sealed class LocalImageMediaRouter(
    LocalImageMediaAdapter local,
    RemoteImageMediaAdapter remote,
    LocalMediaProviderSettingsStore settings) : ILocalImageMedia
{
    private readonly ConcurrentDictionary<string, ILocalImageMedia> _routes = new(StringComparer.Ordinal);

    // Тумблер и живость — по текущему режиму: gateway — живость шлюза, off — всегда нет
    public bool Available => Mode() switch
    {
        LocalMediaProviderSettings.ModeComfy => local.Available,
        LocalMediaProviderSettings.ModeGateway => remote.Available,
        _ => false,
    };

    public bool Configured => Mode() switch
    {
        LocalMediaProviderSettings.ModeComfy => local.Configured,
        LocalMediaProviderSettings.ModeGateway => remote.Configured,
        _ => false,
    };

    public Task<int?> QueueLengthAsync(CancellationToken ct) =>
        Current()?.QueueLengthAsync(ct) ?? Task.FromResult<int?>(null);

    // Список LoRA — только у локального ComfyUI: протокол шлюза v1 его не несёт, off — нет
    public Task<IReadOnlyList<string>?> ListLorasAsync(CancellationToken ct) =>
        Mode() == LocalMediaProviderSettings.ModeComfy
            ? local.ListLorasAsync(ct)
            : Task.FromResult<IReadOnlyList<string>?>(null);

    public int? EtaSeconds(LocalImageOp op, int count, int images) => Current()?.EtaSeconds(op, count, images);

    public int? EtaSeconds(LocalImageOp op, int count, int images, string? model) =>
        Current()?.EtaSeconds(op, count, images, model);

    public async Task<LocalImageSubmitted> SubmitAsync(LocalImageRequest request, CancellationToken ct)
    {
        if (Current() is not { } impl)
            return LocalImageSubmitted.Fail(
                "Локальная генерация картинок выключена (режим «off»). Выберите режим «comfy» или «gateway».");

        var result = await impl.SubmitAsync(request, ct);
        // Маршрут запоминаем по тикету: poll/cancel доиграют на принявшей реализации
        if (result.Ticket is { Length: > 0 } ticket) _routes[ticket] = impl;
        return result;
    }

    public async Task<LocalImagePoll> PollAsync(string ticket, CancellationToken ct)
    {
        var impl = _routes.TryGetValue(ticket, out var routed) ? routed : Current();
        if (impl is null)
            return new LocalImagePoll(LocalImageState.Failed, null, [],
                "Задача не найдена: локальная генерация выключена (режим «off»).");

        var poll = await impl.PollAsync(ticket, ct);
        if (poll.State is LocalImageState.Completed or LocalImageState.Failed) _routes.TryRemove(ticket, out _);
        return poll;
    }

    public async Task<bool> CancelAsync(string ticket, CancellationToken ct)
    {
        var impl = _routes.TryGetValue(ticket, out var routed) ? routed : Current();
        if (impl is null) return false;

        var cancelled = await impl.CancelAsync(ticket, ct);
        if (cancelled) _routes.TryRemove(ticket, out _);
        return cancelled;
    }

    // Углы головы — узел ComfyUI CcsFacePose: через шлюз и в режиме off не поддерживается
    public Task<LocalFacePoseResult> FacePoseAsync(IReadOnlyList<byte[]> images, CancellationToken ct) =>
        Mode() == LocalMediaProviderSettings.ModeComfy
            ? local.FacePoseAsync(images, ct)
            : Task.FromResult(new LocalFacePoseResult(null, "Определение ракурса здесь не поддерживается."));

    // Лица — узел ComfyUI CcsFaceDetect: через шлюз и в режиме off не поддерживается
    public Task<LocalFaceDetectResult> DetectFacesAsync(byte[] image, CancellationToken ct) =>
        Mode() == LocalMediaProviderSettings.ModeComfy
            ? local.DetectFacesAsync(image, ct)
            : Task.FromResult(new LocalFaceDetectResult(0, 0, [], "Детекция лиц здесь не поддерживается."));

    // Модели воркера (Ideogram NF4, BEN3) — только у своего ComfyUI: шлюз площадки их не несёт
    public bool Installed(string model) => Mode() == LocalMediaProviderSettings.ModeComfy && local.Installed(model);

    // Снимок режима на вызов: смена режима применяется со следующего вызова
    private string Mode() => settings.Read().Mode;

    // Реализация текущего режима; null — «off»
    private ILocalImageMedia? Current() => Mode() switch
    {
        LocalMediaProviderSettings.ModeComfy => local,
        LocalMediaProviderSettings.ModeGateway => remote,
        _ => null,
    };
}
