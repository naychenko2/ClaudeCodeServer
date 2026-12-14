using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Controllers;

// Специальности персон и настройки к ним: каталог специальностей с подписями и
// шаблонами прав плюс настройки инстанса (один слой) с именованными пресетами правил
// выбора модели. Специальности — общие для всех пользователей: читать их может любой,
// менять — только админ ([Authorize(Roles = "admin")] на каждой записи). Слоёв
// «пользователь» и «личный» больше нет (v5 стора).
[ApiController]
[Authorize]
[Route("api/specialties")]
public class SpecialtiesController(
    SpecialtySettingsStore settings,
    FallbackSettingsStore fallback,
    PersonaManager personas,
    // Реестр специальностей-данных (B1b): чтение в каталоге и ЕДИНСТВЕННЫЙ путь записи —
    // CRUD api/specialties/custom под ролью admin (Д2).
    SpecialtyRegistryStore registry,
    // Редактор аватаров специальностей (эпик 95956633, шаг 3): зарегистрирован в
    // вертикали images, поэтому зависимость опциональная — на выключенной подсистеме
    // контроллер активируется, а avatar-ручки отвечают гейтом (прецедент —
    // ImageGenerationService? в PersonasController, S2b-1)
    Services.Images.SpecialtyAvatarService? avatars = null) : ControllerBase
{
    private string UserId => User.FindFirstValue(JwtRegisteredClaimNames.Sub)!;

    // Вертикаль генерации выключена: сервиса аватаров в контейнере нет — 503 с причиной
    // (ADR-014 форма 3), а не «провайдер не подключён». null в ответе — сервис на месте.
    private IActionResult? AvatarUnavailable() => avatars is null
        ? StatusCode(503, new { error = "Подсистема генерации изображений выключена (Subsystems:images:Enabled=false)" })
        : null;

    // Поле карточки каталога «аватар специальности»: null — переопределения нет,
    // показывается штатная картинка (комплект фронта + фолбэк на значок)
    private object? AvatarField(string key) => avatars is null ? null : AvatarStateDto(avatars.StateOf(key));

    // Состояние аватара в карточке и ответах ручек редактора
    private static object? AvatarStateDto(Services.Images.SpecialtyAvatarState? state) => state is null ? null : new
    {
        key = state.Key,
        custom = true,
        file = state.ImageFile,
        hasOriginal = state.OriginalFile is not null,
    };

    // Ключ, ДОПУСТИМЫЙ для аватара: запись реестра либо встроенная специальность,
    // кроме «Не задана» (у неё нет ни картинки, ни карточки роли). Ключ нормализуется
    // один раз здесь — все avatar-ручки работают с каноническим ключом.
    private bool TryResolveAvatarKey(string? key, out string normalized, out string label, out string? description)
    {
        normalized = key?.Trim() ?? "";
        label = "";
        description = null;
        if (normalized.Length == 0) return false;
        if (registry.TryGetByKey(normalized, out var definition))
        {
            label = definition.Label;
            description = definition.Description;
            return true;
        }
        if (SpecialtyCatalog.TryGetByKey(normalized, out var entry) && entry.Specialty != PersonaSpecialty.None)
        {
            label = entry.Label;
            description = entry.Description;
            return true;
        }
        return false;
    }

    // Каталог специальностей: ключ (wire-значение), подпись, описание (для карточек
    // панели «Инструкции для роли»), семейство исполнителя, эффективный шаблон прав
    // вызывающего (настройки поверх дефолтов кода) и дефолтные значок с цветом из
    // каталога (только для показа, не настраиваются). Три исполнительские
    // SpecialtyCatalog отдаёт с подписями: «Исполнитель (универсальный)»,
    // «Исполнитель (бэкенд)», «Исполнитель (фронтенд)».
    [HttpGet]
    public IActionResult List()
    {
        var items = new List<object>();
        foreach (var e in SpecialtyCatalog.All)
            items.Add(new
            {
                key = e.Key,
                label = e.Label,
                description = e.Description,
                // B1b: каталог теперь двухслойный — встроенные (false) и записи реестра (true)
                custom = false,
                @base = (string?)null,
                executorFamily = e.ExecutorFamily,
                contract = (PersonaContract?)null,
                promptSections = (List<SpecialtyPromptSection>?)null,
                template = TemplateDto(settings.EffectiveTemplate(UserId, e.Specialty)),
                icon = e.Icon,
                color = e.Color,
                // Админское переопределение аватара (шаг 3 эпика 95956633): null —
                // штатная картинка, иначе файл переопределения
                avatar = AvatarField(e.Key),
            });

        // Записи реестра — данные инстанса поверх каталога: те же поля карточки плюс base,
        // contract и promptSections (форме персоны нужны плейсхолдеры «наследуется от базы»)
        foreach (var d in registry.All())
            items.Add(ProjectCustom(d, settings.EffectiveTemplate(UserId, d.Key)));

        return Ok(items);
    }

    // Эффективный шаблон прав в форме карточки каталога (object — обе ветки списка дают
    // один тип поля: встроенные и записи реестра)
    private static object? TemplateDto(SpecialtyTemplate? template) =>
        template is null ? null : new
        {
            access = template.Access,
            tools = template.Tools,
            disallowedTools = template.DisallowedTools,
        };

    // Карточка записи реестра специальностей-данных
    private object ProjectCustom(SpecialtyDefinition definition, SpecialtyTemplate? template) => new
    {
        key = definition.Key,
        label = definition.Label,
        description = definition.Description,
        custom = true,
        @base = SpecialtyCatalog.KeyOf(definition.Base),
        executorFamily = SpecialtyCatalog.IsExecutorKind(definition.Base),
        contract = definition.Contract,
        promptSections = definition.PromptSections,
        // Типовые умения отдаём в карточке каталога: форма правки шлёт запись целиком,
        // и без текущего значения любое сохранение стёрло бы умения, заданные записью.
        defaultBindings = definition.DefaultBindings,
        template = TemplateDto(template),
        icon = definition.Icon,
        color = definition.Color,
        avatar = AvatarField(definition.Key),
    };

    // Одна специальность: подпись и наследники — персоны вызывающего, наследующие её секции
    // (все с этой специальностью), с числом секций, которые у каждой «своё» (B09).
    // B1b: ключи реестра отвечают той же формой, наследники — по ключу-строке.
    [HttpGet("{key}")]
    public IActionResult Get(string key)
    {
        if (registry.TryGetByKey(key, out var definition))
            return Ok(new
            {
                key = definition.Key,
                label = definition.Label,
                custom = true,
                @base = SpecialtyCatalog.KeyOf(definition.Base),
                avatar = AvatarField(definition.Key),
                inheritors = personas.SpecialtyInheritors(UserId, definition.Key)
                    .Select(i => new { personaId = i.PersonaId, name = i.Name, ownSections = i.OwnSections }),
            });
        if (!SpecialtyCatalog.TryGetByKey(key, out var entry) || entry.Specialty == PersonaSpecialty.None)
            return NotFound(new { error = $"Неизвестная специальность: {key}" });
        return Ok(new
        {
            key = entry.Key,
            label = entry.Label,
            custom = false,
            avatar = AvatarField(entry.Key),
            inheritors = personas.SpecialtyInheritors(UserId, entry.Specialty)
                .Select(i => new { personaId = i.PersonaId, name = i.Name, ownSections = i.OwnSections }),
        });
    }

    // --- Записи реестра специальностей-данных: единственный путь записи (Д2) ---
    //
    // Каждый метод пишет под [Authorize(Roles="admin")]: реестр — данные инстанса, как и
    // слой настроек. GET выше читают все аутентифицированные. Ключ — идентичность записи
    // (маршрут), после создания не меняется: PUT — это правка той же записи.
    //
    // Контракт роли проверяется ТЕМ ЖЕ валидатором, что CRUD персон
    // (PersonaManager.ExceedsContractLimit), секции и типовые умения — валидатором слоя
    // настроек (SpecialtySettingsStore.ValidatePromptAndBindings): второго валидатора нет.

    public class SpecialtyDefinitionRequest
    {
        public string? Label { get; set; }
        public string? Description { get; set; }
        // База поведения — встроенный ключ каталога («reviewer», «executor»…), кроме «none»
        public string? Base { get; set; }
        public string? Icon { get; set; }
        public string? Color { get; set; }
        public PersonaContract? Contract { get; set; }
        public List<SpecialtyPromptSection>? PromptSections { get; set; }
        public List<SpecialtyDefaultBinding>? DefaultBindings { get; set; }
    }

    [HttpPost("custom/{key}")]
    [Authorize(Roles = "admin")]
    public IActionResult CreateCustom(string key, [FromBody] SpecialtyDefinitionRequest? req)
    {
        if (req is null) return BadRequest(new { error = "Не задано тело специальности" });
        var normalizedKey = key?.Trim() ?? "";
        if (registry.TryGetByKey(normalizedKey, out _))
            return Conflict(new { error = $"Специальность уже существует: {normalizedKey}" });
        if (ValidateCustom(normalizedKey, req) is { } error) return BadRequest(new { error });
        if (registry.Upsert(normalizedKey, BuildDefinition(normalizedKey, req), UserId) is { } storeError)
            return BadRequest(new { error = storeError });
        registry.TryGetByKey(normalizedKey, out var saved);
        return Ok(ProjectCustom(saved!, settings.EffectiveTemplate(UserId, saved!.Key)));
    }

    [HttpPut("custom/{key}")]
    [Authorize(Roles = "admin")]
    public IActionResult UpdateCustom(string key, [FromBody] SpecialtyDefinitionRequest? req)
    {
        if (req is null) return BadRequest(new { error = "Не задано тело специальности" });
        var normalizedKey = key?.Trim() ?? "";
        if (!registry.TryGetByKey(normalizedKey, out _))
            return NotFound(new { error = $"Специальность не найдена: {normalizedKey}" });
        if (ValidateCustom(normalizedKey, req) is { } error) return BadRequest(new { error });
        if (registry.Upsert(normalizedKey, BuildDefinition(normalizedKey, req), UserId) is { } storeError)
            return BadRequest(new { error = storeError });
        registry.TryGetByKey(normalizedKey, out var saved);
        return Ok(ProjectCustom(saved!, settings.EffectiveTemplate(UserId, saved!.Key)));
    }

    // Удаление: ключ занят хотя бы одной персоной любого владельца — 409 с числом персон.
    // Свободный — запись реестра и её запись настроек удаляются одной операцией: сначала
    // реестр (его отказ — 404, настройки не трогаем), затем настройки того же ключа.
    // Гонку DELETE ∥ DELETE разводит лок реестра: второй получает «не найдена» и 404, файлы
    // не расходятся. Параллельное создание персоны с этим ключом безопасно: неизвестный ключ
    // читается как None (fail-closed), исключения нет.
    [HttpDelete("custom/{key}")]
    [Authorize(Roles = "admin")]
    public IActionResult DeleteCustom(string key)
    {
        var normalizedKey = key?.Trim() ?? "";
        if (!registry.TryGetByKey(normalizedKey, out var definition))
            return NotFound(new { error = $"Специальность не найдена: {normalizedKey}" });

        var users = personas.GetAllInternal()
            .Where(p => string.Equals(SpecialtyRefParser.EffectiveKey(p), definition.Key,
                StringComparison.OrdinalIgnoreCase))
            .Select(p => p.Name)
            .ToList();
        if (users.Count > 0)
            return StatusCode(409, new
            {
                error = $"Специальность используют персон: {users.Count}. Сначала смените им специальность",
                personas = users.Count,
                names = users,
            });

        if (registry.Delete(normalizedKey) is { } storeError)
            return NotFound(new { error = storeError });
        settings.RemoveSpecialty(normalizedKey);
        return NoContent();
    }

    // --- Аватар специальности: загрузка, кроп, генерация, выбор, сброс ---
    //
    // Эпик 95956633, шаг 3 (разрез 7c75c982): все операции смены картинки — admin-only.
    // Чтение ТЕКУЩЕЙ картинки открыто всем аутентифицированным (карточку видят все);
    // исходник и кандидаты — только admin (это черновики редактора). Штатный комплект
    // живёт на фронте (frontend/src/assets/specialties), здесь — управляемое
    // переопределение: GET без переопределения отвечает 404, и фронт показывает штатное.
    //
    // Генерация запускается только ЯВНЫМ запросом (кнопка админа): очередь догоняющей
    // генерации для специальностей не используется (ImageBackfillService зовётся лишь
    // из явных путей — autoAvatar при создании, ручная генерация, онбординг; наследующий
    // аватар персоны без явного действия в очередь не попадает — тест
    // ПроектнаяПерсонаБезAutoAvatar_ГенерацияIBackfillNeZapuskautsa).
    // Ключ допустим для аватара: запись реестра или встроенная специальность, кроме
    // «Не задана» (TryResolveAvatarKey); неизвестный ключ — 404.

    // Текущая картинка специальности: переопределение, если задано. Без параметра size
    // отдаётся основной файл (комплект штатных картинок — 320×320, миниатюр нет).
    // Кэш долгий и immutable: имя файла меняется при каждой смене аватара
    // (прецедент — GET {id}/avatar персоны, PersonasController).
    // Контракт ?v=<file> (эпик 95956633, хвосты плана v2): запрос с версией-именем
    // файла отдаёт ЭТОТ файл — кэш-бастинг после смены аватара, пока браузер ещё
    // держит immutable-ответ на URL без параметра. URL без параметра работает как
    // прежде. Черновики (original-*) через ?v не отдаются: исходник — admin-ручка
    // GET {key}/avatar/original, кандидаты — GET {key}/avatar/candidate/{file}
    [HttpGet("{key}/avatar")]
    public IActionResult GetAvatar(string key, [FromQuery] string? v = null)
    {
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });
        // Вертикаль выключена: состояния нет — фронт показывает штатную картинку (404)
        var state = avatars?.StateOf(normalized);
        if (state is null || string.IsNullOrEmpty(state.ImageFile)) return NotFound();

        var file = state.ImageFile;
        if (!string.IsNullOrWhiteSpace(v))
        {
            // Имя — последний сегмент пути (защита от path-traversal, как у кандидата
            // персоны); «.»/«..» отбрасываются явно — Path.GetFileName их сохраняет
            file = Path.GetFileName(v!.Trim());
            if (string.IsNullOrEmpty(file) || file is "." or "..") return NotFound();
            if (file.StartsWith("original-", StringComparison.Ordinal)) return NotFound();
        }

        var full = SafePath.Join(avatars!.AssetsRoot, Path.Combine(normalized, file));
        if (!System.IO.File.Exists(full)) return NotFound();

        // Имя файла уникально для содержимого (GUID при каждой записи) — ответ
        // кэшируется тем же заголовком, что и без параметра
        Response.Headers.CacheControl = "private, max-age=604800, immutable";
        return ImageAssetHelper.PhysicalFileByExt(full);
    }

    // Исходник загруженного аватара (превью для перекропа) — только admin
    [HttpGet("{key}/avatar/original")]
    [Authorize(Roles = "admin")]
    public IActionResult GetAvatarOriginal(string key)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });

        var state = avatars!.StateOf(normalized);
        if (state is null || string.IsNullOrEmpty(state.OriginalFile)) return NotFound();

        var full = SafePath.Join(avatars.AssetsRoot, Path.Combine(normalized, state.OriginalFile));
        if (!System.IO.File.Exists(full)) return NotFound();

        Response.Headers.CacheControl = "private, max-age=604800, immutable";
        return ImageAssetHelper.PhysicalFileByExt(full);
    }

    // Кандидат генерации (превью в галерее выбора) — только admin. Имя — сегмент пути
    // папки candidates (защита от path-traversal, как у GET кандидата персоны)
    [HttpGet("{key}/avatar/candidate/{file}")]
    [Authorize(Roles = "admin")]
    public IActionResult GetAvatarCandidate(string key, string file)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });

        var safe = Path.GetFileName(file);
        var full = SafePath.Join(avatars!.AssetsRoot, Path.Combine(normalized, "candidates", safe));
        if (!System.IO.File.Exists(full)) return NotFound();
        return ImageAssetHelper.PhysicalFileByExt(full);
    }

    // Загрузка своего аватара: оригинал + кропнутый квадрат + параметры кропа.
    // Валидация картинок (ContentType из белого списка И magic bytes) — в сервисе
    [HttpPost("{key}/avatar/upload")]
    [Authorize(Roles = "admin")]
    [RequestSizeLimit(15_000_000)]
    public async Task<IActionResult> UploadAvatar(string key,
        [FromForm] IFormFile? original, [FromForm] IFormFile? cropped, [FromForm] string? crop)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });
        if (original is null || cropped is null)
            return BadRequest(new { error = "Нужны файлы original и cropped" });

        var (error, state) = await avatars!.UploadAsync(normalized, original, cropped, crop);
        if (error is not null) return BadRequest(new { error });
        return Ok(AvatarStateDto(state));
    }

    // Перекроп сохранённого оригинала: новая кропнутая картинка + параметры
    [HttpPost("{key}/avatar/recrop")]
    [Authorize(Roles = "admin")]
    [RequestSizeLimit(5_000_000)]
    public async Task<IActionResult> RecropAvatar(string key,
        [FromForm] IFormFile? cropped, [FromForm] string? crop)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });
        if (cropped is null) return BadRequest(new { error = "Нужен файл cropped" });

        var (error, state) = await avatars!.RecropAsync(normalized, cropped, crop);
        if (error is not null) return BadRequest(new { error });
        return Ok(AvatarStateDto(state));
    }

    public class GenerateSpecialtyAvatarRequest
    {
        // Пусто — штатный промпт стиля комплекта (бумажная аппликация)
        public string? Prompt { get; set; }
        // Число кандидатов; по умолчанию 4, потолок 4 (как у генерации аватара персоны)
        public int? Count { get; set; }
    }

    // Явно сгенерировать кандидатов (состояние аватара не меняется до выбора).
    // Трата атрибутируется вызвавшему админу: specialties — общесистемная сущность,
    // projectId не называется; инициатор — человек (ручка REST, агентского входа нет)
    [HttpPost("{key}/avatar/generate")]
    [Authorize(Roles = "admin")]
    public async Task<IActionResult> GenerateAvatar(string key, [FromBody] GenerateSpecialtyAvatarRequest? body)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out var label, out var description))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });

        var (files, error) = await avatars!.GenerateAsync(normalized, label, description,
            body?.Prompt, body?.Count, UserId, Models.SpendInitiators.Human, UserId);
        if (error is not null) return BadRequest(new { error });
        return Ok(new { candidates = files });
    }

    public record SelectSpecialtyAvatarRequest(string? File);

    // Выбрать кандидата как аватар специальности
    [HttpPost("{key}/avatar/select")]
    [Authorize(Roles = "admin")]
    public IActionResult SelectAvatar(string key, [FromBody] SelectSpecialtyAvatarRequest? body)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });

        var result = avatars!.Select(normalized, body?.File ?? "");
        // Кандидата нет — 404 (как у выбора кандидата персоны), отказ записи — 400
        if (!result.Found) return NotFound(new { error = result.Error });
        if (result.Error is not null) return BadRequest(new { error = result.Error });
        return Ok(AvatarStateDto(result.State));
    }

    // Сброс к штатной картинке: состояние снимается, файлы специальности удаляются
    [HttpPost("{key}/avatar/reset")]
    [Authorize(Roles = "admin")]
    public IActionResult ResetAvatar(string key)
    {
        if (AvatarUnavailable() is { } unavailable) return unavailable;
        if (!TryResolveAvatarKey(key, out var normalized, out _, out _))
            return NotFound(new { error = $"Неизвестная специальность: {key}" });

        avatars!.Reset(normalized);
        return Ok(new { key = normalized, custom = false });
    }

    // Валидация записи по §2 разреза. Ключ — шаблон и не встроенный; подпись 1–60 и не
    // совпадает ни со встроенной, ни с другой записью (своя запись при правке не считается);
    // описание ≤ 200; база — встроенная специальность, кроме «Не задана»; контракт — общий
    // валидатор персон; секции и типовые умения — валидатор слоя настроек. Значок и цвет
    // проверяет стор реестра (свой отказ 400) — белые списки уже в нём.
    private string? ValidateCustom(string key, SpecialtyDefinitionRequest req)
    {
        if (!SpecialtyRegistryStore.KeyPattern.IsMatch(key))
            return "Ключ специальности: 3–48 символов, начинается со строчной латинской буквы, "
                + "дальше латинские буквы и цифры";
        if (SpecialtyCatalog.TryGetByKey(key, out _) || SpecialtySettingsStore.IsAnyKey(key))
            return $"Ключ специальности занят встроенной специальностью: {key}";

        var label = req.Label?.Trim() ?? "";
        if (label.Length is < 1 or > 60)
            return "Подпись специальности: 1–60 символов";
        if (SpecialtyCatalog.All.Any(e => string.Equals(e.Label?.Trim(), label, StringComparison.OrdinalIgnoreCase)))
            return $"Подпись уже занята: {label}";
        if (registry.All().Any(d => !string.Equals(d.Key, key, StringComparison.OrdinalIgnoreCase)
                && string.Equals(d.Label?.Trim(), label, StringComparison.OrdinalIgnoreCase)))
            return $"Подпись уже занята: {label}";

        var description = req.Description?.Trim() ?? "";
        if (description.Length > 200)
            return "Описание специальности не длиннее 200 символов";

        if (!TryParseBase(req.Base, out _))
            return "База специальности — встроенная специальность, кроме «Не задана»";

        if (PersonaManager.ExceedsContractLimit(req.Contract, null, 0, out var contractError))
            return contractError;

        var sections = req.PromptSections?
            .Select(s => new SpecialtyPromptSectionSettings { Id = s.Id, Enabled = s.Enabled, Text = s.Text })
            .ToList();
        return SpecialtySettingsStore.ValidatePromptAndBindings(sections, req.DefaultBindings, key);
    }

    // База поведения записи: только встроенный ключ каталога, кроме «Не задана»
    private static bool TryParseBase(string? raw, out PersonaSpecialty specialty)
    {
        specialty = PersonaSpecialty.None;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        if (!SpecialtyCatalog.TryGetByKey(raw.Trim(), out var entry)) return false;
        if (entry.Specialty == PersonaSpecialty.None) return false;
        specialty = entry.Specialty;
        return true;
    }

    private static SpecialtyDefinition BuildDefinition(string key, SpecialtyDefinitionRequest req)
    {
        TryParseBase(req.Base, out var specialty);
        return new SpecialtyDefinition
        {
            Key = key,
            Label = req.Label!.Trim(),
            Description = req.Description?.Trim() ?? "",
            Base = specialty,
            Icon = req.Icon?.Trim() ?? "",
            Color = req.Color?.Trim() ?? "",
            Contract = req.Contract,
            PromptSections = req.PromptSections,
            DefaultBindings = req.DefaultBindings,
            CreatedAt = DateTime.UtcNow,
        };
    }

    // Каталог секций промптов: состав секций задаёт система, здесь — их метаданные и
    // дефолты кода по каждой специальности (включённость и типовой текст — пресет
    // «Типовой текст…» и база для клиентского резолва поверх слоёв). Профиль типовых
    // умений роли отдаётся ЭФФЕКТИВНЫМ для вызывающего (owner → user → global → дефолт
    // кода): его фронт не резолвит сам, и именно с ним сверяется счётчик «не хватает
    // типовых умений: N» и кнопка «Применить типовые» (материализация идёт тем же
    // резолвом). Поэтому перечитывание каталога после сохранения роли видит свежий
    // профиль. Секции — дефолты кода: их резолв по слоям фронт делает сам (слои
    // отдаются как есть в settings).
    [HttpGet("prompt-sections")]
    public IActionResult PromptSectionsCatalog()
    {
        return Ok(new
        {
            textLimit = SpecialtyPromptPresets.SectionTextLimit,
            sections = SpecialtyPromptPresets.Sections.Select(s => new
            {
                id = s.Id,
                label = s.Label,
                description = s.Description,
            }),
            specialties = SpecialtyCatalog.All
                .Where(e => e.Specialty != PersonaSpecialty.None)
                .ToDictionary(
                    e => e.Key,
                    e => new
                    {
                        sections = SpecialtyPromptPresets.Sections.Select(s => new
                        {
                            id = s.Id,
                            enabled = SpecialtyPromptPresets.DefaultEnabled(s.Id, e.Specialty),
                            text = SpecialtyPromptPresets.DefaultText(s.Id, e.Specialty),
                        }),
                        defaultBindings = settings.EffectiveDefaultBindings(UserId, e.Specialty)
                            .Select(b => new
                            {
                                type = b.Type,
                                mode = b.Mode,
                                condition = b.Condition,
                                skillName = b.SkillName,
                            }),
                    }),
        });
    }

    // Настройки специальностей и пресетов-цепочек: ОДИН слой (общий для инстанса) плюс
    // список пресетов. Поле scope у пресета сохранено ради контракта фронта, значение
    // теперь всегда global.
    //
    // Контракт v2 (ADR-007): пресет хранит упорядоченную цепочку steps (не rules);
    // у специальности — матрица моделей по уровням (tierStrong/Medium/Weak) + defaultTier;
    // у слоя — defaultSpecialty («любая специальность»). Слой сериализуется как есть
    // (SpecialtySettingsLayer), пресеты разворачиваются в плоский список со steps.
    [HttpGet("settings")]
    public IActionResult GetSettings()
    {
        return Ok(new
        {
            version = SpecialtySettingsStore.FormatVersion,
            // Эффективный бюджет подмен цепочки хода (ADR-007 §4): per-owner → global →
            // дефолт, значение клампится в 1..HardMaxSubstitutions (FallbackSettingsStore).
            // Фронт приглушает шаги пресета за этим пределом как «обычно не используется» —
            // без этого числа UI хардкодил дефолт и считал приглушение от неверного потолка.
            maxSubstitutions = fallback.ResolveMaxSubstitutions(UserId),
            global = settings.Snapshot.Global,
            presets = settings.EffectivePresetsWithScope(UserId).Select(e => new
            {
                id = e.Preset.Id,
                name = e.Preset.Name,
                description = e.Preset.Description,
                steps = e.Preset.Steps,
                scope = e.Scope,
            }),
        });
    }

    // A1c (разрез §2 «Персистентные…»): после успешной записи настроек — перематериализовать
    // персистентные права наследующих персон, чтобы снимок для отката кода не протухал.
    // Ручки не адресуют одну специальность (слой целый), поэтому обход по всем специальностям
    // каталога; вызов идемпотентен: изменений нет — записи стора нет. Бюджет подмен и уровни
    // своих персон прав не касаются, но план требует свежий снимок после любой записи панели —
    // пустой прогон здесь дёшев и без изменений. Сама перематериализация не бросает (лог) —
    // ответ ручки она не валит.
    private void RematerializeInheritingPersonas()
    {
        foreach (var entry in SpecialtyCatalog.All)
            personas.RematerializeSpecialtyAccess(entry.Specialty);
    }

    // Замена глобального слоя — только админ (общие значения инстанса).
    [HttpPut("settings/global")]
    [Authorize(Roles = "admin")]
    public IActionResult SetGlobalSettings([FromBody] SpecialtySettingsLayer layer)
    {
        if (layer is null) return BadRequest(new { error = "Не задан слой настроек" });
        if (settings.SetGlobal(layer) is { } error) return BadRequest(new { error });
        RematerializeInheritingPersonas();
        return Ok(new { global = settings.Snapshot.Global });
    }

    // Короткого маршрута PUT /settings больше нет: он был синонимом записи личного слоя,
    // и оставленный «для совместимости с фронтом» стал бы единственной незакрытой ролью
    // точкой записи per-owner (ADR-012). Запись — только settings/global.

    // --- Бюджет подмен цепочки хода (MaxSubstitutions) ---
    //
    // Раньше был только GET (поле maxSubstitutions в settings) — теперь и запись.
    // Значение клампится в 1..HardMaxSubstitutions стором; null = снять настройку.
    // Личный бюджет подмен снят вместе со слоями специальностей: осталось общее
    // значение инстанса (сам FallbackSettingsStore слои поддерживает — они нужны
    // другим местам, здесь мы их просто не выставляем).

    public class FallbackMaxRequest
    {
        public int? MaxSubstitutions { get; set; }
    }

    // Глобальный бюджет подмен — только админ (общее значение инстанса).
    [HttpPut("settings/fallback/global")]
    [Authorize(Roles = "admin")]
    public IActionResult SetGlobalMaxSubstitutions([FromBody] FallbackMaxRequest? body)
    {
        if (fallback.SetGlobal(body?.MaxSubstitutions) is { } error) return BadRequest(new { error });
        RematerializeInheritingPersonas();
        return Ok(new { maxSubstitutions = fallback.Snapshot.Global.MaxSubstitutions });
    }

    // --- Сброс настроек моделей к дефолтам кода ---
    //
    // Слой один, поэтому сброс один. Предпросмотр НЕ гейтится ролью осознанно —
    // GetSettings и так отдаёт весь слой любому, секретом счёт по нему не является.
    // key — ключ одной специальности («any» — «Любая специальность»); не задан — весь слой.

    public class SpecialtyResetRequest
    {
        public string? Key { get; set; }
    }

    [HttpGet("settings/reset/global/preview")]
    public IActionResult PreviewResetGlobal([FromQuery] string? key) => Reset(key, apply: false);

    [HttpPost("settings/reset/global")]
    [Authorize(Roles = "admin")]
    public IActionResult ResetGlobal([FromBody] SpecialtyResetRequest? body = null) =>
        Reset(body?.Key, apply: true);

    // --- Сброс уровней у своих персон ---
    //
    // Маршрут reset/owner пережил снятие слоёв, но сузился: специальностей он больше не
    // касается вовсе (общий слой чистит только админ через reset/global), а вторая его
    // половина — «сбросить уровни у МОИХ персон» — к слоям отношения не имела и осталась:
    // персона была и остаётся per-owner сущностью (ADR-012, открытый вопрос — решение
    // архитектора). Ответ вырожден в персон.

    [HttpGet("settings/reset/owner/preview")]
    public IActionResult PreviewResetPersonaTiers() => ResetPersonaTiers(apply: false);

    [HttpPost("settings/reset/owner")]
    public IActionResult ResetOwner() => ResetPersonaTiers(apply: true);

    private IActionResult ResetPersonaTiers(bool apply)
    {
        var touched = personas.ResetTierMatrices(UserId, apply);
        // Тот же порядок, что у Reset: перематериализация только после реальной записи
        if (apply) RematerializeInheritingPersonas();
        return Ok(new
        {
            personas = touched.Count,
            personaNames = touched.Select(p => p.Name),
        });
    }

    // Общий счёт предпросмотра и сброса: одна и та же ветка, apply решает, писать ли.
    private IActionResult Reset(string? key, bool apply)
    {
        string? resolvedKey = null;
        if (key is not null && !TryNormalizeKey(key, out resolvedKey))
            return BadRequest(new { error = $"Неизвестная специальность: {key}" });

        var result = settings.ResetModelSettings(resolvedKey, apply);
        // Предпросмотр (apply=false) ничего не писал — перематериализация не нужна
        if (apply) RematerializeInheritingPersonas();
        return Ok(new
        {
            specialties = result.Changed,
            shadowed = result.Shadowed,
        });
    }

    // Ключ точечного сброса в канонический вид каталога; «any» — «Любая специальность».
    // Пустой ключ ключом не считается (ValidateLayer в этот путь не заходит).
    private static bool TryNormalizeKey(string key, out string? normalized)
    {
        normalized = null;
        if (string.IsNullOrWhiteSpace(key)) return false;
        if (SpecialtySettingsStore.IsAnyKey(key.Trim()))
        {
            normalized = SpecialtyCatalog.AnySpecialtyKey;
            return true;
        }
        if (!SpecialtyCatalog.TryGetByKey(key, out var entry)) return false;
        normalized = entry.Key;
        return true;
    }
}
