using System.Text.Json.Serialization;
using ClaudeHomeServer.Services.Media;

namespace ClaudeHomeServer.Services.VideoEditor.Contracts;

// КОНТРАКТЫ ДНЯ 1 (ADR-022, раздел «Контракты»): форма JSON, на которую опирается фронт. Правка поля —
// отдельным коммитом `refactor(videoEditor): контракт …` и строкой в доклад, молча не менять.
// Сводные примеры каждого DTO лежат в ADR, их сверяет тест VideoContractExamplesTests.

// Кадр сцены: Kind = "image" — версия нити редактора картинок (ThreadId, VersionId, Follow: кадр сам
// переходит на новую версию нити) или Kind = "file" — картинка проекта (Path от корня проекта через «/»).
// Поля чужого вида не выводятся. FileName — человеческое имя загруженного «С компьютера» файла («кадр-а.png»),
// для подписи; идентичность кадра он не меняет, сервер кладёт его при загрузке и держит рядом с файлом.
// Initiator — human | agent: кто сделал версию, на которую кадр перешёл по follow (кладёт только FilmFrameFollower из
// события «Картинок»); не указан у кадра, выбранного руками или агентом через настройки. По нему фронт ставит «✦ Claude»
// только у правки агента: сам факт «кадр сменился без моего клика» правку человека в «Картинках» от агентской не отличает.
public sealed record FrameRef(
    string Kind,
    string? ThreadId = null,
    string? VersionId = null,
    bool? Follow = null,
    string? Path = null,
    string? FileName = null,
    string? Initiator = null)
{
    public const string KindImage = "image";
    public const string KindFile = "file";

    public static FrameRef Image(string threadId, string versionId, bool follow = true, string? initiator = null) =>
        new(KindImage, ThreadId: threadId, VersionId: versionId, Follow: follow, Initiator: initiator);

    public static FrameRef File(string path, string? fileName = null) => new(KindFile, Path: path, FileName: fileName);
}

// Рамка подрезки кадров A/B под формат сцены (ADR-025 §5): Anchor — CropAnchors.* (left | center | right |
// top | bottom); не указан — по центру. Кадр режется на сервере до модели, исходный файл не меняется
public sealed record VideoFrameFitDto(string? Anchor = null);

// Настройки сцены: что снимать и чем. null у поля — сцена его не задаёт, берётся из префов.
// Format — желание «Формата» (ADR-025: хранится желание, действующий формат считает резолвер на каждом чтении);
// Aspect остаётся ЗЕРКАЛОМ Format.Aspect (читают FilmSceneSaver и старый фронт), пишут его оба пути.
// FrameFit — рамка подрезки кадров, когда их пропорции не совпадают с форматом сцены
public sealed record VideoSceneSettingsDto(
    FrameRef? FrameA,
    FrameRef? FrameB,
    string Text,
    string? Provider,
    string? Model,
    int? DurationSec,
    string? Aspect,
    bool? Sound,
    int? Count,
    MediaFormat? Format = null,
    VideoFrameFitDto? FrameFit = null);

// Замок формата сцены фильма (ADR-025 §11): сцена на позиции > 0 следует пропорциям фильма (их задала сцена 1).
// FilmPath — файл .film, Aspect — пропорции фильма. Смена пропорций у такой сцены без force — 409 film_format_locked
public sealed record VideoFormatLockDto(string FilmPath, string Aspect);

// Кадры последней съёмки сцены были подрезаны под её формат: Aspect — пропорции сцены, FrameA и FrameB —
// пропорции исходных кадров («16:9»); null — этот кадр не подрезался. Превью до съёмки — ручка frames/preview
public sealed record VideoFramesCroppedDto(string Aspect, string? FrameA, string? FrameB, string Anchor);

// Цена в своей валюте поставщика: Currency — usd | credits | local (local бесплатен, Amount = 0)
public sealed record VideoCostDto(string Currency, double Amount);

// Снимок входов в момент съёмки: по нему считается «Кадр/текст изменён после съёмки».
// FrameA и FrameB — подписи кадров: «image:{threadId}:{versionId}» или «file:{path}»
public sealed record VideoInputsSnapshotDto(string Text, string? FrameA, string? FrameB);

// Версия клипа — один вариант запуска. Width и Height — размер ролика, если драйвер его знает (local — всегда).
// UpscaleError — у «Макс» local H3 увеличение до 1440p не удалось (ошибка или отмена), а версия — съёмка 768p,
// сохранённая как есть: текст причины. 768p вместо 1440p молча не подставляется никогда — поле и есть пометка
// «увеличение не удалось»; UpscaleCancelled = true — его отменил человек (отличать от сбоя по тексту нельзя), иначе поля нет (решение Андрея по Б2 ждёт подтверждения: поведение переключается одной константой). File — путь в рабочей папке модуля от её корня; клиент читает
// файл ручкой GET …/scenes/{sceneId}/versions/{versionId}/file. License — лицензия модели на момент запуска
public sealed record VideoClipVersionDto(
    string VersionId,
    int Number,
    string JobId,
    int Variant,
    string Provider,
    string Model,
    double DurationSec,
    long SizeBytes,
    bool HasSound,
    string? License,
    VideoCostDto? Cost,
    string Initiator,
    VideoInputsSnapshotDto Inputs,
    DateTime CreatedAt,
    int? Width = null,
    int? Height = null,
    string? UpscaleError = null,
    bool? UpscaleCancelled = null,
    // Версия получена действием «Увеличить» (RelayVSR): 2 или 4; поля нет — обычная съёмка. Размер Width×Height — уже увеличенный
    int? EnhanceScale = null);

// Запуск в нить: якорь в ленте — по JobId. Status — VideoLaunchStatus.*. Interrupted дублирует
// Status == "interrupted" ради простого условия на фронте: запуск оборвал перезапуск сервера,
// готовые версии сохранены
public sealed record VideoLaunchDto(
    string JobId,
    DateTime At,
    string Status,
    bool Interrupted,
    string Initiator,
    string Provider,
    string Model,
    int Count,
    string? Prompt,
    string? License,
    string? Error);

public static class VideoLaunchStatus
{
    public const string Running = "running";
    public const string Done = "done";
    public const string Failed = "failed";
    public const string Cancelled = "cancelled";
    // Запуск оборвал перезапуск сервера: реестр задач в памяти, результата не будет
    public const string Interrupted = "interrupted";
}

public static class VideoInitiators
{
    public const string Human = "human";
    public const string Agent = "agent";
}

// «Кадр/текст изменён — переснять»: что поменялось относительно снимка текущей версии
public sealed record VideoSceneStaleDto(bool Text, bool FrameA, bool FrameB, string? VersionId);

// Какие версии в каком файле проекта лежат («Сохранить сцену»)
// SavedAt — когда сохранили (для «Зафиксировать только этот чат», ADR-023 §3.3); у записей, сделанных до КТ-5, нет
public sealed record VideoSavedFileDto(string VersionId, string Path, DateTime? SavedAt = null);

// Место сцены в фильме проекта: Path — файл .film, Position — номер строки с нуля
public sealed record VideoFilmRefDto(string Path, int Position);

// Сцена — нить: один клип между кадром A и кадром B, версии, запуски, снимок для «переснять»
public sealed record VideoSceneDto(
    string SceneId,
    string Name,
    string Folder,
    VideoSceneSettingsDto Settings,
    IReadOnlyList<VideoClipVersionDto> Versions,
    string? CurrentVersionId,
    IReadOnlyList<VideoLaunchDto> Launches,
    VideoSceneStaleDto? Stale,
    IReadOnlyList<VideoSavedFileDto> SavedFiles,
    VideoFilmRefDto? FilmRef,
    DateTime CreatedAt,
    VideoFormatLockDto? LockedBy = null,
    bool? FormatMismatch = null,
    VideoFramesCroppedDto? FramesCropped = null);

// Фокус чата: сцена в работе и открытый фильм (путь .film). null — нет
public sealed record VideoFocusDto(string? SceneId, string? FilmPath);

// Нити сцен чата одним куском: Revision растёт с каждой записью, запись со старой ревизией — 409
// со свежим состоянием в теле
public sealed record VideoThreadsStateDto(VideoFocusDto Focus, long Revision, IReadOnlyList<VideoSceneDto> Scenes);

// Состояние модуля для чата одним запросом: нити, каталог, префы
public sealed record VideoStateDto(VideoThreadsStateDto Threads, VideoCatalogDto Catalog, VideoPrefsDto Prefs);

// Выбор человека для области: null у поля — не настраивал. Format — формат видео проекта (желание, ADR-025),
// Aspect — его зеркало; новая сцена засевает своё желание отсюда
public sealed record VideoPrefsDto(
    string? Provider,
    string? Model,
    int? DurationSec,
    string? Aspect,
    bool? Sound,
    int? Count,
    MediaFormat? Format = null);

// Каталог для полосы и панели: заведённые поставщики в порядке показа, у каждого — доступен ли он
// В ЭТОЙ области и почему нет. AutoProviders — порядок, в каком «Авто» их перебирает (одна точка
// AutoCandidates): фронт не считает его сам
public sealed record VideoCatalogDto(
    IReadOnlyList<VideoProviderDto> Providers,
    string AutoModelId,
    int MaxCount,
    IReadOnlyList<string> AutoProviders);

public sealed record VideoProviderDto(
    string Key,
    string Label,
    string PriceUnit,
    bool Available,
    string? Reason,
    IReadOnlyList<VideoModelDto> Models);

// Durations и Aspects — что модель принимает; LastFrame — умеет ли «кадр A → кадр B»;
// Format — возможности по формату (null — «Как у модели», размеров модель не сообщает).
// Experimental — экспериментальная модель, берётся только ручным выбором; FirstFrameOptional — снимает и без кадра;
// Hint — подсказка человеку (что даёт и чем хуже соседей); TextOnly — модель снимает только по тексту:
// кадры A и B не принимает (у остальных моделей поля нет)
public sealed record VideoModelDto(
    string Id,
    string Label,
    IReadOnlyList<int> Durations,
    IReadOnlyList<string> Aspects,
    bool Sound,
    bool LastFrame,
    string? License,
    MediaFormatCaps? Format = null,
    bool? Experimental = null,
    bool? FirstFrameOptional = null,
    string? Hint = null,
    bool? TextOnly = null);
