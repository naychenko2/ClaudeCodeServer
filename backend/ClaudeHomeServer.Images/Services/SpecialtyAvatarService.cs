using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using Microsoft.AspNetCore.Http;

namespace ClaudeHomeServer.Services.Images;

// Состояние аватара одной специальности: какой файл сейчас основной (ImageFile), есть ли
// исходник загрузки (OriginalFile — для перекропа) и параметры кропа. Нет записи — у
// специальности нет переопределения, показывается штатная картинка (комплект фронта
// frontend/src/assets/specialties/{roleKey}.jpg, фолбэк — значок через RoleAvatar).
// Один набор файлов на специальность (разрез 7c75c982): кроп-параметры хранятся здесь же.
public sealed class SpecialtyAvatarState
{
    // Ключ специальности (встроенный каталог или запись реестра) — идентичность записи
    public string Key { get; set; } = "";
    // Основной файл аватара (avatar-{guid}{ext}) —cache-busting в имени файла
    public string ImageFile { get; set; } = "";
    // Исходник загруженного файла (original-{guid}{ext}); null — у картинки нет исходника
    // (кандидат генерации), перекроп недоступен
    public string? OriginalFile { get; set; }
    // Параметры кропа загрузки (null — не заданы)
    public AvatarCropState? Crop { get; set; }
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

// Очередь состояния аватаров специальностей: data/specialty-avatars.json.
//
// Бэкап: file лежит в data/ и едет в основной архив по общему правилу (как
// image-backfill.json); секретов не содержит. Ломающее изменение структуры =
// инкремент FormatVersion (правило BackupSchema); файл мелкий, список состояний
// аддитивен по ключу.
//
// Образец — ImageBackfillStore: снимок неизменяемый, запись целиком под локом;
// чтение устойчиво к регистру имён свойств (стор пишет PascalCase, руками правят
// в camelCase — ловушка ImageGenerationSettingsStore).
public sealed class SpecialtyAvatarStore
{
    // Версия формата файла; инкремент при ломающем изменении структуры
    public const int FormatVersion = 1;
    public const string FileName = "specialty-avatars.json";

    public sealed class SpecialtyAvatarFile
    {
        public int Version { get; set; } = FormatVersion;
        public List<SpecialtyAvatarState> States { get; set; } = [];
    }

    // Каталог файлов аватаров: {data}/specialty-avatars/{key}/
    public string AssetsRoot { get; }

    private readonly string _storePath;
    private readonly ILogger<SpecialtyAvatarStore>? _log;
    private readonly Lock _writeLock = new();
    private volatile SpecialtyAvatarFile _file = new();

    public SpecialtyAvatarStore(IConfiguration config, ILogger<SpecialtyAvatarStore>? log = null)
    {
        _log = log;
        // Путь выводим ТОЛЬКО от DataPath (как остальные сторы вертикали): иначе файл
        // лёг бы рядом с исполняемым и состояние потерялось при деплое.
        var dataPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        var dir = Path.GetDirectoryName(dataPath)!;
        _storePath = Path.Combine(dir, FileName);
        AssetsRoot = Path.Combine(dir, "specialty-avatars");
        Load();
    }

    /// <summary>Состояние специальности; null — переопределения нет (штатная картинка).</summary>
    public SpecialtyAvatarState? Get(string key) => _file.States
        .FirstOrDefault(s => string.Equals(s.Key, key, StringComparison.OrdinalIgnoreCase));

    /// <summary>Поставить состояние (создать или заменить запись ключа).</summary>
    public void Set(SpecialtyAvatarState state)
    {
        lock (_writeLock)
        {
            var next = _file.States
                .Where(s => !string.Equals(s.Key, state.Key, StringComparison.OrdinalIgnoreCase))
                .ToList();
            next.Add(state);
            Write(new SpecialtyAvatarFile { Version = FormatVersion, States = next });
        }
    }

    /// <summary>Снять состояние (сброс к штатной картинке). Файлы удаляет вызывающий.</summary>
    public void Remove(string key)
    {
        lock (_writeLock)
        {
            var next = _file.States
                .Where(s => !string.Equals(s.Key, key, StringComparison.OrdinalIgnoreCase))
                .ToList();
            if (next.Count == _file.States.Count) return;
            Write(new SpecialtyAvatarFile { Version = FormatVersion, States = next });
        }
    }

    private void Write(SpecialtyAvatarFile file)
    {
        _file = file;
        try
        {
            JsonFileStore.Save(_storePath, file);
        }
        catch (Exception ex)
        {
            // Состояние уже применено в памяти — теряем только персистентность до рестарта
            _log?.LogError(ex, "Не удалось записать {Path}", _storePath);
        }
    }

    private static readonly JsonSerializerOptions LoadOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    private void Load()
    {
        var file = JsonFileStore.Load<SpecialtyAvatarFile>(_storePath, LoadOptions, _log);
        if (file is null) return;
        if (file.Version > FormatVersion)
        {
            // Файл снят более новым кодом: незнакомую структуру не применяем —
            // пустое состояние безопаснее (специальности покажут штатные картинки)
            _log?.LogWarning(
                "{File} имеет формат {FileVersion} новее поддерживаемого {Version} — стартую без состояний",
                FileName, file.Version, FormatVersion);
            return;
        }
        // Записи без ключа или основного файла — мусор: не показываем битое состояние
        file.States = file.States?
            .Where(s => !string.IsNullOrWhiteSpace(s.Key) && !string.IsNullOrWhiteSpace(s.ImageFile))
            .ToList() ?? [];
        _file = file;
    }
}

/// <summary>
/// Аватары специальностей: админский набор файлов на специальность — загрузка с кропом,
/// перекроп, явная генерация кандидатов, выбор и сброс к штатной картинке (эпик 95956633,
/// шаг 3, разрез 7c75c982: исходник, кандидаты и операции смены — только admin; штатный
/// комплект живёт на фронте, здесь только управляемое переопределение).
///
/// Генерация — только по явному запросу вызывающего (кнопка «сгенерировать»): очередь
/// догоняющей генерации (ImageBackfillService) для специальностей НЕ используется —
/// фоновых портретов роли не бывает. Трата генерации атрибутируется вызвавшему админу
/// (ownerId = его id, projectId = null: специальности — общесистемная сущность,
/// не проектная).
///
/// Сервис зарегистрирован в вертикали images (AddImageGeneration): на выключенной
/// подсистеме у контроллера его нет, и ручки отвечают 503 — редактор аватаров часть
/// раздела генерации картинок.
/// </summary>
public sealed class SpecialtyAvatarService(
    SpecialtyAvatarStore store,
    ImageGenerationService images,
    ILogger<SpecialtyAvatarService> log)
{
    // Потолок кандидатов за один явный запрос — как у генерации аватара персоны
    private const int MaxCandidates = 4;

    /// <summary>Каталог файлов аватаров: {data}/specialty-avatars/.</summary>
    public string AssetsRoot => store.AssetsRoot;

    /// <summary>Состояние специальности; null — переопределения нет.</summary>
    public SpecialtyAvatarState? StateOf(string key) => store.Get(key);

    // Ключ — один сегмент пути: только буквы и цифры (ключи каталога и реестра так
    // устроены; проверка — второй рубеж после разбора ключа контроллером)
    private static bool IsSafeKey(string key) =>
        key.Length > 0 && key.All(c => char.IsAsciiLetterOrDigit(c));

    // Каталог файлов специальности; создание — у вызывающего (запись сюда не входит)
    private string KeyDir(string key) => Path.Combine(store.AssetsRoot, key);

    // Удалить файл, если он есть (смена аватара не оставляет хвостов)
    private static void TryDeleteFile(string? path)
    {
        if (string.IsNullOrEmpty(path)) return;
        try { if (File.Exists(path)) File.Delete(path); } catch { }
    }

    // Путь файла в каталоге ключа; пустое/null имя — null (состояния ещё не было)
    private static string? OrNullIn(string dir, string? fileName) =>
        string.IsNullOrEmpty(fileName) ? null : Path.Combine(dir, fileName);

    /// <summary>
    /// Загрузка своего аватара: оригинал + кропнутый квадрат + параметры кропа.
    /// Валидация — заявленный ContentType из белого списка И настоящие magic bytes,
    /// расширение — по фактическому типу (ImageAssetHelper.ValidateImageAsync).
    /// Прежний аватар специальности и его исходник заменяются (старые файлы удаляются).
    /// </summary>
    public async Task<(string? Error, SpecialtyAvatarState? State)> UploadAsync(
        string key, IFormFile original, IFormFile cropped, string? cropJson)
    {
        if (!IsSafeKey(key)) return ("Неверный ключ специальности", null);

        var originalCheck = await ImageAssetHelper.ValidateImageAsync(original);
        if (originalCheck.Error is not null) return (originalCheck.Error, null);
        var croppedCheck = await ImageAssetHelper.ValidateImageAsync(cropped);
        if (croppedCheck.Error is not null) return (croppedCheck.Error, null);

        var dir = KeyDir(key);
        var previous = store.Get(key);
        try
        {
            Directory.CreateDirectory(dir);
            var originalName = $"original-{Guid.NewGuid():N}{originalCheck.Ext}";
            var imageName = $"avatar-{Guid.NewGuid():N}{croppedCheck.Ext}";
            await ImageAssetHelper.SaveFormFileAsync(original, Path.Combine(dir, originalName));
            await ImageAssetHelper.SaveFormFileAsync(cropped, Path.Combine(dir, imageName));

            var state = new SpecialtyAvatarState
            {
                Key = key,
                ImageFile = imageName,
                OriginalFile = originalName,
                Crop = ImageAssetHelper.ParseCrop(cropJson),
                UpdatedAt = DateTime.UtcNow,
            };
            store.Set(state);
            // Старые файлы удаляем ПОСЛЕ записи состояния: окно, в котором основного
            // файла ещё нет, короче, чем окно с двумя живыми аватарами
            TryDeleteFile(OrNullIn(dir, previous?.ImageFile));
            TryDeleteFile(OrNullIn(dir, previous?.OriginalFile));
            return (null, state);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log.LogWarning(ex, "Не удалось сохранить аватар специальности {Key}", key);
            return ("Не удалось сохранить файл аватара", null);
        }
    }

    /// <summary>
    /// Перекроп сохранённого оригинала: новая кропнутая картинка + параметры. Исходник
    /// есть только у загруженного аватара — у выбранного кандидата генерации его нет.
    /// </summary>
    public async Task<(string? Error, SpecialtyAvatarState? State)> RecropAsync(
        string key, IFormFile cropped, string? cropJson)
    {
        if (!IsSafeKey(key)) return ("Неверный ключ специальности", null);
        var state = store.Get(key);
        if (state is null || string.IsNullOrEmpty(state.OriginalFile))
            return ("У специальности нет оригинала для перекропа", null);

        var croppedCheck = await ImageAssetHelper.ValidateImageAsync(cropped);
        if (croppedCheck.Error is not null) return (croppedCheck.Error, null);

        var dir = KeyDir(key);
        try
        {
            Directory.CreateDirectory(dir);
            var imageName = $"avatar-{Guid.NewGuid():N}{croppedCheck.Ext}";
            await ImageAssetHelper.SaveFormFileAsync(cropped, Path.Combine(dir, imageName));

            var updated = new SpecialtyAvatarState
            {
                Key = key,
                ImageFile = imageName,
                OriginalFile = state.OriginalFile,
                Crop = ImageAssetHelper.ParseCrop(cropJson),
                UpdatedAt = DateTime.UtcNow,
            };
            store.Set(updated);
            TryDeleteFile(Path.Combine(dir, state.ImageFile));
            return (null, updated);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log.LogWarning(ex, "Не удалось сохранить перекроп аватара специальности {Key}", key);
            return ("Не удалось сохранить файл аватара", null);
        }
    }

    /// <summary>
    /// Явно сгенерировать кандидатов аватара специальности (кнопка админа). Состояние
    /// аватара НЕ меняется до выбора: кандидаты живут в candidates/ и показываются
    /// в галерее. Промпт пуст → штатный стиль комплекта (бумажная аппликация, палитра
    /// макета docs/mockups/specialties-avatars); свой промпт админа идёт как есть.
    /// Очередь догоняющей генерации не трогается: отказ — отказ, фон роли не дорисует.
    /// </summary>
    public async Task<(IReadOnlyList<string>? Files, string? Error)> GenerateAsync(
        string key, string label, string? description, string? prompt, int? count,
        string ownerId, string initiator, string? actorUserId)
    {
        if (!IsSafeKey(key)) return (null, "Неверный ключ специальности");

        var promptText = string.IsNullOrWhiteSpace(prompt)
            ? DefaultPrompt(label, description)
            : prompt.Trim();
        var total = count is >= 1 and <= MaxCandidates ? count.Value : MaxCandidates;

        // Место генерации — persona-avatar: отдельного места у аватара специальности нет,
        // настройка провайдера и модели общая для «лицевых» картинок (ImagePlaces.All).
        // Трата — на вызвавшего админа (он же нажал кнопку), проект не называется:
        // специальности общесистемные.
        IReadOnlyList<GeneratedImage> generated;
        try
        {
            generated = await images.GenerateManyAsync(ImagePlaces.PersonaAvatar, promptText, total,
                ownerId, initiator, actorUserId, projectId: null, ct: CancellationToken.None);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "Генерация аватара специальности {Key} сорвалась", key);
            return (null, "Не удалось сгенерировать изображение");
        }
        if (generated.Count == 0) return (null, "Не удалось сгенерировать изображение");

        var dir = KeyDir(key);
        var candDir = Path.Combine(dir, "candidates");
        try
        {
            // Свежая папка кандидатов: прошлую генерацию перекрываем (образец —
            // PersonasCrudService.GenerateAvatarAsync)
            if (Directory.Exists(candDir)) Directory.Delete(candDir, recursive: true);
            Directory.CreateDirectory(candDir);

            var files = new List<string>();
            foreach (var img in generated)
            {
                var ext = ImageAssetHelper.ExtFor(img.ContentType);
                var name = $"cand-{Guid.NewGuid():N}{ext}";
                await File.WriteAllBytesAsync(Path.Combine(candDir, name), img.Bytes);
                files.Add(name);
            }
            return (files, null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log.LogWarning(ex, "Не удалось записать кандидатов аватара специальности {Key}", key);
            return (null, "Не удалось сохранить сгенерированные изображения");
        }
    }

    /// <summary>
    /// Итог выбора кандидата. Found=false — кандидата нет (HTTP 404, как у выбора
    /// кандидата персоны); Error при Found=true — отказ записи (HTTP 400).
    /// </summary>
    public sealed record SelectResult(bool Found, string? Error, SpecialtyAvatarState? State);

    /// <summary>
    /// Выбрать кандидата как аватар специальности: копируем в основной файл (новое имя —
    /// cache-busting), чистим папку кандидатов и прежний основной файл. Исходник и кроп
    /// у кандидата нет: перекроп доступен только после загрузки своего файла.
    /// </summary>
    public SelectResult Select(string key, string file)
    {
        if (!IsSafeKey(key)) return new SelectResult(true, "Неверный ключ специальности", null);
        // Имя кандидата — только сегмент пути папки candidates (защита от traversal)
        var safe = Path.GetFileName(file);
        if (string.IsNullOrWhiteSpace(safe)) return new SelectResult(true, "Не указан файл", null);

        var dir = KeyDir(key);
        var candPath = Path.Combine(dir, "candidates", safe);
        if (!File.Exists(candPath)) return new SelectResult(false, "Кандидат не найден", null);

        try
        {
            var ext = Path.GetExtension(candPath);
            var fileName = $"avatar-{Guid.NewGuid():N}{ext}";
            File.Copy(candPath, Path.Combine(dir, fileName), overwrite: true);

            var previous = store.Get(key);
            var state = new SpecialtyAvatarState
            {
                Key = key,
                ImageFile = fileName,
                OriginalFile = null,
                Crop = null,
                UpdatedAt = DateTime.UtcNow,
            };
            store.Set(state);

            // Прежний основной файл и папка кандидатов удаляются после записи состояния
            TryDeleteFile(OrNullIn(dir, previous?.ImageFile));
            if (Directory.Exists(Path.Combine(dir, "candidates")))
                Directory.Delete(Path.Combine(dir, "candidates"), recursive: true);
            return new SelectResult(true, null, state);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            log.LogWarning(ex, "Не удалось выбрать аватар специальности {Key}", key);
            return new SelectResult(true, "Не удалось применить выбранный файл", null);
        }
    }

    /// <summary>
    /// Сброс к штатной картинке: состояние снимается, весь набор файлов специальности
    /// (аватар, исходник, кандидаты) удаляется. Идемпотентен: без состояния — no-op.
    /// </summary>
    public void Reset(string key)
    {
        if (!IsSafeKey(key)) return;
        store.Remove(key);
        var dir = KeyDir(key);
        try
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Состояние уже снято — показ переключился на штатную картинку; хвосты
            // файлов не видны ни через API (чтение идёт по состоянию), ни через каталог
            log.LogWarning(ex, "Не удалось удалить файлы аватара специальности {Key}", key);
        }
    }

    // Штатный промпт — стиль принятого комплекта аватаров специальностей (макет
    // docs/mockups/specialties-avatars/proposal.md, направление B «бумажная
    // аппликация», выбор человека 26.08.2026): палитра задаётся жёстко списком,
    // металл и глянец запрещены, один предмет по центру, без текста. Формулировка
    // намеренно НЕ фото-портретная: символ роли рядом с фото-аватарками персон
    // не должен читаться как вторая персона.
    private static string DefaultPrompt(string label, string? description)
    {
        var subject = string.IsNullOrWhiteSpace(description)
            ? label
            : $"{label} — {description}";
        return "Paper collage illustration: a single symbol object representing the role " +
               $"«{subject}». Layers of matte paper (terracotta #D97757, ochre #C9915B, " +
               "sand #E8D9C2, warm brown #8A5A44) with soft shadows between layers, solid cream " +
               "background #F4F0E8. One object centered, margins around it, no text, no table, " +
               "no props, no metallic, no shiny surfaces, square crop.";
    }
}