using ClaudeHomeServer.Services.Images.LocalMedia;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.MediaGateway;

/// <summary>
/// Белый список моделей видео медиа-шлюза v2 (М3, ADR-044 §9): ЕДИНСТВЕННЫЙ источник состава
/// для capabilities (секция видео), валидации заявки и таблицы ETA. Имена — id шва
/// <see cref="LocalVideoModels"/>, потолки — статики графов <see cref="ComfyWorkflows"/>.
///
/// В список входят ровно модели шва, которые шлюз умеет снимать: MiniMax H3 (i2v, первый кадр
/// обязателен), Kandinsky 6 Lite и LTX-2.5 (снимают по тексту, первый кадр необязателен).
/// Новая модель не появляется здесь молча — состав держит сторож в тестах.
/// </summary>
public static class MediaGatewayVideoModels
{
    /// <summary>
    /// Потолок длительности шлюза: видео дольше 10 с — десятки минут GPU, в первой версии
    /// не отдаём (совпадает с LocalMediaOptions.MaxVideoSeconds по умолчанию).
    /// </summary>
    public const int MaxSeconds = 10;

    /// <summary>
    /// Возможности модели для capabilities и валидации: какие кадры нужны и принимаются,
    /// какие длительности и ключи size допустимы, есть ли звук.
    /// </summary>
    public sealed record Capability(
        string Id,
        bool FirstFrameRequired,
        bool TextToVideo,
        bool LastFrameSupported,
        IReadOnlyList<int> Seconds,
        IReadOnlyList<string> Sizes,
        bool Sound);

    private static readonly string[] H3Sizes = [.. ComfyWorkflows.VideoSizes.Keys];

    // MiniMax H3 — i2v: без первого кадра не снимает, берёт последний, 1..10 с, full|half
    private static readonly Capability H3 = new(
        LocalVideoModels.MiniMaxH3,
        FirstFrameRequired: true,
        TextToVideo: false,
        LastFrameSupported: true,
        Seconds: [.. Enumerable.Range(1, MaxSeconds)],
        Sizes: H3Sizes,
        Sound: true);

    // Kandinsky 6 Lite — ровно 5 с, первый кадр необязателен, последний не берёт;
    // поле size шов не использует, но ключи size принимает
    private static readonly Capability Kandinsky = new(
        LocalVideoModels.Kandinsky6Lite,
        FirstFrameRequired: false,
        TextToVideo: true,
        LastFrameSupported: false,
        Seconds: [ComfyWorkflows.Kandinsky6Seconds],
        Sizes: H3Sizes,
        Sound: true);

    // LTX-2.5 — 3..5 с, первый и последний кадры необязательны; размер в шве задаётся
    // ориентацией landscape|portrait (портретный первый кадр у шва сам переставляет стороны)
    private static readonly Capability Ltx = new(
        LocalVideoModels.Ltx25,
        FirstFrameRequired: false,
        TextToVideo: true,
        LastFrameSupported: true,
        Seconds: [.. Enumerable.Range(ComfyWorkflows.Ltx25MinSeconds,
            ComfyWorkflows.Ltx25MaxSeconds - ComfyWorkflows.Ltx25MinSeconds + 1)],
        Sizes: ["landscape", "portrait"],
        Sound: true);

    /// <summary>Весь белый список шлюза — по нему строятся capabilities, валидация и ETA.</summary>
    public static readonly IReadOnlyList<Capability> All = [H3, Kandinsky, Ltx];

    /// <summary>Модель по умолчанию: null в заявке — MiniMax H3 (умолчание шва).</summary>
    public static Capability Default => H3;

    /// <summary>
    /// Модель белого списка; null/пусто — MiniMax H3 (умолчание шва), незнакомое значение — null
    /// (отказ валидации, а не умолчание). Регистр и пробелы по краям не делают модель чужой.
    /// </summary>
    public static Capability? Find(string? model)
    {
        if (string.IsNullOrWhiteSpace(model)) return Default;
        var id = model.Trim();
        return All.FirstOrDefault(c => string.Equals(c.Id, id, StringComparison.OrdinalIgnoreCase));
    }

    /// <summary>Входит ли id в белый список шлюза (null — умолчание, тоже входит).</summary>
    public static bool IsKnown(string? model) => Find(model) is not null;
}
