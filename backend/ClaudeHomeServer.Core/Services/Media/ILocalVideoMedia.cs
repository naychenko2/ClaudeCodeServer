namespace ClaudeHomeServer.Services.Media;

// Шов «локальная съёмка видео» для модуля «Видео» (ADR-022 §3): движок local-media (ComfyUI на своей GPU,
// шаблон ImageToVideo с узлом last_frame) живёт в вертикали Images, модуль на неё не ссылается.
// Реализация — адаптер в Images (напрямую в ComfyClient, мимо LocalMediaCollector); нет подсистемы images —
// нет и регистрации. Шов байтовый, в папку проекта ничего не пишет. Ticket — prompt_id ComfyUI: он приходит
// только от драйвера в процессе, снаружи его не передают.
public interface ILocalVideoMedia
{
    // Тумблеры local-media включены и ComfyUI отвечал недавно. Не блокирует: проверка живости кешируется
    bool Available { get; }

    // Тумблеры включены — поставщик заведён, даже если ComfyUI сейчас лежит
    bool Configured { get; }

    // Длина общей очереди ComfyUI (идущая плюс ждущие, с чужими прогонами); null — недоступен
    Task<int?> QueueLengthAsync(CancellationToken ct);

    // Ожидаемое время съёмки по таблице замеров local-media; null — не замерено или запрос неверен
    int? EtaSeconds(LocalVideoRequest request);

    Task<LocalVideoSubmitted> SubmitAsync(LocalVideoRequest request, CancellationToken ct);

    Task<LocalVideoPoll> PollAsync(string ticket, CancellationToken ct);

    // Время апскейла «Макс» (1440p) после съёмки этого запроса по таблице замеров; null — ролик такой длины не замерен.
    // Сумма с EtaSeconds даёт полное время запуска (ADR-025, решение 1)
    int? UpscaleEtaSeconds(LocalVideoRequest request) => null;

    // Вторая тяжёлая задача: латентный апскейл ЗАВЕРШЁННОЙ съёмки по её тикету (target — "1440p"). Латент съёмки
    // адаптер держит до конца апскейла; новый тикет опрашивают PollAsync и снимают CancelAsync, как у съёмки.
    // Тикета нет в памяти (рестарт) или латент не сохранился — Fail с причиной. Реализация по умолчанию — «не умею»
    Task<LocalVideoSubmitted> SubmitUpscaleAsync(string ticket, string target, CancellationToken ct) =>
        Task.FromResult(LocalVideoSubmitted.Fail("Увеличение недоступно: адаптер локальной съёмки его не поддерживает."));

    // Сколько живёт контекст съёмки для увеличения (латент и входы в ComfyUI, тикет в памяти): после этого срока
    // «Повторить увеличение» уже нельзя, а файлы убирает чистка адаптера
    static readonly TimeSpan ShotTtl = TimeSpan.FromHours(12);

    // Можно ли сейчас увеличить съёмку по её тикету (контекст жив, латент сохранён). Нет — Fail у SubmitUpscaleAsync
    bool CanUpscale(string ticket) => false;

    // «Увеличить» готовый ролик ×2 / ×4 (RelayVSR в ядре ComfyUI, отдельное действие над версией, не часть «Макс»):
    // время по таблице замеров для ролика width×height и seconds секунд; null — размер или длина не замерены
    int? EnhanceEtaSeconds(int scale, int width, int height, double seconds) => null;

    // Тяжёлая задача GPU: ролик целиком в ComfyUI, звук исходника адаптер возвращает на место сам (RelayVSR звук не
    // переносит). Тикет опрашивают PollAsync и снимают CancelAsync, как у съёмки. Нет ffmpeg, размер вне замеренных
    // пределов или очередь занята — Fail с причиной. Реализация по умолчанию — «не умею»
    Task<LocalVideoSubmitted> SubmitEnhanceAsync(LocalVideoEnhanceRequest request, CancellationToken ct) =>
        Task.FromResult(LocalVideoSubmitted.Fail("Увеличение ролика недоступно: адаптер локальной съёмки его не поддерживает."));

    // Снять задачу: ждущую — из очереди, идущую — прервать адресно по её prompt_id. Задачи в очереди нет — false
    Task<bool> CancelAsync(string ticket, CancellationToken ct);

    // Необязательная модель (LocalVideoModels.NeedsInstall) поставлена на стенд: её узлы и веса ставятся отдельно
    // от ComfyUI, поэтому без машинного тумблера модель в каталог не попадает. По умолчанию — нет
    bool Installed(string model) => false;
}

// FirstFrame — обязательный первый кадр (байты картинки), LastFrame — последний (узел last_frame).
// Seconds — длительность (потолок — LocalMediaService.MaxVideoSeconds), Size — "full" | "half", Fast — ускоренный режим.
// Model — модель шва (LocalVideoModels); null — MiniMax H3. У Kandinsky 6 Lite FirstFrame необязателен (пустой — съёмка
// по тексту), LastFrame не берётся, Seconds — только 5, Size и Fast не действуют; звук, как у H3, есть всегда.
// У LTX-2.5 FirstFrame тоже необязателен, LastFrame не берётся, Seconds — 3–5, Size — "landscape" | "portrait"
// (720p в пропорции 16:9 или 9:16), Fast не действует. У pi-H3 1.5 оба кадра обязательны, Seconds — только 5,
// размер — только full (1344×768), Fast не действует (вместо него Spark Attention в самом графе).
// У SANA-Video 2.5 съёмка только по тексту: любой непустой кадр — отказ до очереди, LastFrame не берётся,
// Seconds — только 5, Size — только full (1344×768), Fast не действует; звук, как у H3, есть всегда
public sealed record LocalVideoRequest(
    string Prompt,
    byte[] FirstFrame,
    byte[]? LastFrame = null,
    int Seconds = 5,
    string Size = "full",
    bool? Fast = null,
    long? Seed = null,
    // Метка происхождения прогона (шаг 23): кто, из какой сессии, вид, операция, тяжёлая ли.
    // null — вызывающая сторона ещё не передаёт (шаги 28–30); реестр пишет неопределённое происхождение.
    LocalJobOrigin? Origin = null,
    string? Model = null);

// Идентификаторы локальных видеомоделей — общие для модуля «Видео» и адаптера local-media
public static class LocalVideoModels
{
    public const string MiniMaxH3 = "minimax-h3";
    public const string Kandinsky6Lite = "kandinsky-6-lite";
    public const string Ltx25 = "ltx-2.5";

    public static bool IsKandinsky(string? model) =>
        string.Equals(model?.Trim(), Kandinsky6Lite, StringComparison.OrdinalIgnoreCase);

    public static bool IsLtx(string? model) =>
        string.Equals(model?.Trim(), Ltx25, StringComparison.OrdinalIgnoreCase);

    // pi-H3 1.5 (Lakonik): адаптер DWD на 2 шага поверх весов H3 (int8 ConvRot), узлы ComfyUI-piFlow и Spark Attention
    // ядра. A/B 10.12: 1344×768, 124 кадра, кадры A и B, звук — 79 с против 213 с у H3. Только ручной выбор
    public const string PiH3 = "pi-h3-1.5";

    public static bool IsPiH3(string? model) =>
        string.Equals(model?.Trim(), PiH3, StringComparison.OrdinalIgnoreCase);

    // SANA-Video 2.5 (Yebisu FineQuant w6a8): few-step дистиллят MiniMax-H3, съёмка только по тексту
    // с звуком. Проверенный профиль SANA-1: 1344×768, 5 с, 24 кадра/с, 4 шага, другой профиль не гарантируется.
    // Экспериментальная модель — только ручной выбор, «Авто» её не берёт; веса и узел ставятся на стенд отдельно
    public const string Sana25 = "sana-video-2.5";

    public static bool IsSana25(string? model) =>
        string.Equals(model?.Trim(), Sana25, StringComparison.OrdinalIgnoreCase);

    // Модели, которых нет в базовой установке стенда: в каталоге — только при ILocalVideoMedia.Installed
    public static bool NeedsInstall(string? model) => IsPiH3(model) || IsSana25(model);
}

// Video — mp4 исходной версии; Scale — 2 или 4; Origin — метка происхождения прогона (владелец, чат, «видео ×2», тяжёлый)
public sealed record LocalVideoEnhanceRequest(byte[] Video, int Scale, LocalJobOrigin? Origin = null);

// Busy — очередь GPU занята или ComfyUI не ответил: «попробуй позже», а не ошибка запроса
public sealed record LocalVideoSubmitted(string? Ticket, int? QueuePosition, int? EtaSeconds, string? Error, bool Busy = false)
{
    public static LocalVideoSubmitted Fail(string error, bool busy = false) => new(null, null, null, error, busy);
}

public enum LocalVideoState { Queued, Running, Completed, Failed }

// Warning — временный сбой опроса (ComfyUI не ответил), задача при этом жива; Percent — доля шагов сэмплера 0..1
// по прогрессу ComfyUI (null — данных нет). Gpu — снимок очереди GPU (шаг 26; пока null).
public sealed record LocalVideoPoll(
    LocalVideoState State,
    int? QueuePosition,
    LocalVideoFile? File,
    string? Error,
    string? Warning = null,
    double? Percent = null,
    LocalGpuQueueInfo? Gpu = null);

// Extension — с точкой («.mp4»); HasSound — в ролике есть звуковая дорожка
// Width и Height — размер ролика, если адаптер его знает (у увеличения — всегда)
public sealed record LocalVideoFile(byte[] Bytes, string ContentType, string Extension, bool HasSound, int? Width = null, int? Height = null);
