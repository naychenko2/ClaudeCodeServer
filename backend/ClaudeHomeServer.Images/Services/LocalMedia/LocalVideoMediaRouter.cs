using System.Collections.Concurrent;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.Images.LocalMedia;

// Маршрутизатор шва ILocalVideoMedia (М4, по образцу LocalImageMediaRouter): реализацию
// выбирает режим поставщика (data/local-media-provider.json) НА КАЖДЫЙ вызов — смена режима
// не требует рестарта. comfy → локальный ComfyUI, gateway → медиа-шлюз v2, off → недоступно.
//
// Звук идёт своим роутером (LocalAudioMediaRouter, М6): швы раздельные, тикеты не
// перепутать.
//
// Режим читается снимком один раз на вызов: переключение посреди запроса не даёт NRE —
// запрос доигрывает на выбранной реализации, следующий идёт по новому режиму. Тикет
// запоминает, кому поставлена задача, — опрос и отмена доигрывают там же, даже если
// режим уже сменился (иначе задача ComfyUI «пропала» бы в шлюзе и наоборот).
public sealed class LocalVideoMediaRouter(
    LocalVideoMediaAdapter local,
    RemoteVideoMediaAdapter remote,
    LocalMediaProviderSettingsStore settings) : ILocalVideoMedia
{
    private readonly ConcurrentDictionary<string, ILocalVideoMedia> _routes = new(StringComparer.Ordinal);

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

    public int? EtaSeconds(LocalVideoRequest request) => Current()?.EtaSeconds(request);

    public int? UpscaleEtaSeconds(LocalVideoRequest request) => Current()?.UpscaleEtaSeconds(request);

    public bool CanUpscale(string ticket) => Current()?.CanUpscale(ticket) ?? false;

    public int? EnhanceEtaSeconds(int scale, int width, int height, double seconds) =>
        Current()?.EnhanceEtaSeconds(scale, width, height, seconds);

    public async Task<LocalVideoSubmitted> SubmitAsync(LocalVideoRequest request, CancellationToken ct)
    {
        if (Current() is not { } impl)
            return LocalVideoSubmitted.Fail(
                "Локальная съёмка видео выключена (режим «off»). Выберите режим «comfy» или «gateway».");

        var result = await impl.SubmitAsync(request, ct);
        // Маршрут запоминаем по тикету: poll/cancel доиграют на принявшей реализации
        if (result.Ticket is { Length: > 0 } ticket) _routes[ticket] = impl;
        return result;
    }

    public async Task<LocalVideoPoll> PollAsync(string ticket, CancellationToken ct)
    {
        var impl = _routes.TryGetValue(ticket, out var routed) ? routed : Current();
        if (impl is null)
            return new LocalVideoPoll(LocalVideoState.Failed, null, null,
                "Задача не найдена: локальная съёмка видео выключена (режим «off»).");

        var poll = await impl.PollAsync(ticket, ct);
        if (poll.State is LocalVideoState.Completed or LocalVideoState.Failed) _routes.TryRemove(ticket, out _);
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

    // Увеличение и улучшение видео: делегируются принятой реализации. У удалённого адаптера
    // эти методы вне версии — умолчания шва дают честный отказ, а не 500
    public async Task<LocalVideoSubmitted> SubmitUpscaleAsync(string ticket, string target, CancellationToken ct)
    {
        if (Current() is not { } impl)
            return LocalVideoSubmitted.Fail(
                "Увеличение недоступно: локальная съёмка видео выключена (режим «off»).");
        var result = await impl.SubmitUpscaleAsync(ticket, target, ct);
        if (result.Ticket is { Length: > 0 } t) _routes[t] = impl;
        return result;
    }

    public async Task<LocalVideoSubmitted> SubmitEnhanceAsync(LocalVideoEnhanceRequest request, CancellationToken ct)
    {
        if (Current() is not { } impl)
            return LocalVideoSubmitted.Fail(
                "Увеличение ролика недоступно: локальная съёмка видео выключена (режим «off»).");
        var result = await impl.SubmitEnhanceAsync(request, ct);
        if (result.Ticket is { Length: > 0 } t) _routes[t] = impl;
        return result;
    }

    // Модели воркера (pi-H3, SANA-Video 2.5) — только у своего ComfyUI: шлюз площадки их не несёт.
    // Без проброса работает умолчание интерфейса (false), и в бою модели не появляются
    // в каталоге «Видео» вовсе (дефект 1a3d228a)
    public bool Installed(string model) =>
        Mode() == LocalMediaProviderSettings.ModeComfy && Current()?.Installed(model) == true;

    // Снимок режима на вызов: смена режима применяется со следующего вызова
    private string Mode() => settings.Read().Mode;

    // Реализация текущего режима; null — «off»
    private ILocalVideoMedia? Current() => Mode() switch
    {
        LocalMediaProviderSettings.ModeComfy => local,
        LocalMediaProviderSettings.ModeGateway => remote,
        _ => null,
    };
}