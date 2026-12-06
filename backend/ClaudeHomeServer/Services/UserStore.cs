using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.ChildMode;
using ClaudeHomeServer.Services.Git;
using Microsoft.AspNetCore.Identity;

namespace ClaudeHomeServer.Services;

public class UserStore : IForgejoAccountStore, IUserStore
{
    private readonly string _filePath;
    private readonly PasswordHasher<User> _hasher = new();
    private List<User> _users = [];
    // Поколения записи детского профиля (Г36): счётчик на владельца, живёт только в памяти и
    // только под _lock. Откат отказавшего PUT (RestoreChildProfile) применяется лишь к СВОЕЙ
    // записи — поколение читается и двигается в той же критической секции, что запись профиля.
    // Формат users.json не меняется; рестарт значения теряет — незавершённых запросов после
    // рестарта нет. Ключ — id ребёнка (не экземпляр объекта).
    private readonly Dictionary<string, long> _childProfileGenerations = new();
    // DevPassword работает только когда задан в конфиге (обычно только в Development)
    private readonly string? _devPassword;
    // UserStore — Singleton, шарится между конкурентными HTTP-запросами. Все чтения/мутации
    // _users и запись файла идут под этим локом, иначе возможны IOException на File.WriteAllText
    // из двух потоков и "Collection was modified" в JsonSerializer. Лок реентерабельный, поэтому
    // мутирующие методы спокойно вызывают Save() уже из-под взятого лока.
    private readonly object _lock = new();

    // Сведение родного Claude к семейству на записи; без реестра (юнит-тесты) — по форме id
    private readonly Llm.LlmProviderRegistry? _providers;
    private readonly ILogger<UserStore> _logger;

    // Файл NT-хэшей для NTLM WebDAV (вне data/). Пишется ТОЛЬКО отсюда — в моменты, когда
    // открытый пароль виден; null — юнит-тесты и стенды без NTLM
    private readonly WebDav.NtlmUserFile? _ntlm;

    public UserStore(IConfiguration config, IHostEnvironment env, ILogger<UserStore> logger,
        Llm.LlmProviderRegistry? providers = null, WebDav.NtlmUserFile? ntlm = null)
    {
        _providers = providers;
        _logger = logger;
        _ntlm = ntlm;
        _filePath = ResolveUsersFilePath(config);

        // DevPassword — мастер-пароль для всех аккаунтов; допустим ТОЛЬКО в Development.
        // В проде игнорируем, даже если задан в конфиге (иначе один пароль открывает всё).
        var devPassword = config["Auth:DevPassword"];
        if (!string.IsNullOrEmpty(devPassword))
        {
            if (env.IsDevelopment())
                _devPassword = devPassword;
            else
                logger.LogWarning("Auth:DevPassword задан вне среды Development — ПРОИГНОРИРОВАН из соображений безопасности.");
        }

        Load(logger); // конструктор однопоточен — отдельный лок не нужен
        // Пользователи, удалённые при остановленном сервере, не должны входить по NTLM
        _ntlm?.Retain(_users.Select(u => u.Username));
    }

    /// <summary>Путь users.json экземпляра: рядом с projects.json из DataPath. Им же метится файл NTLM-хэшей.</summary>
    internal static string ResolveUsersFilePath(IConfiguration config)
    {
        var dataPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        var dataDir = Path.GetDirectoryName(dataPath) ?? Path.Combine(AppContext.BaseDirectory, "data");
        return Path.Combine(dataDir, "users.json");
    }

    private void Load(ILogger logger)
    {
        // Повреждённый файл JsonFileStore сохранит в .bak и вернёт null — тогда создаём дефолтного пользователя
        var doc = JsonFileStore.Load<UsersFile>(_filePath, JsonOptions, logger);
        if (doc is not null)
        {
            _users = doc.Users ?? [];
            // Разовая миграция: выкидываем легаси-поле NtHash из файла. Само по себе
            // неизвестное поле десериализации не мешает, но пока файл не переписан,
            // NT-хэш продолжает лежать на диске и уезжать в облачный архив.
            if (HasLegacyNtHash())
            {
                Save();
                logger.LogInformation("users.json: удалено легаси-поле NtHash (NT-хэш пароля больше не хранится)");
            }
            MigrateIntroCompleted(logger);
            return;
        }

        // Случайный пароль вместо предсказуемого admin/admin: печатается в лог ОДИН раз.
        // Предсказуемый дефолт = открытый вход при первом старте на любом стенде.
        var generatedPassword = Convert.ToBase64String(
            System.Security.Cryptography.RandomNumberGenerator.GetBytes(12))
            .Replace("+", "").Replace("/", "").Replace("=", "");
        var admin = new User { Username = "admin", Role = "admin" };
        SetPasswordInternal(admin, generatedPassword);
        _users = [admin];
        Save();

        logger.LogWarning(
            "\n╔══════════════════════════════════════════════╗\n" +
            "║  СОЗДАН ПОЛЬЗОВАТЕЛЬ ПО УМОЛЧАНИЮ           ║\n" +
            "║  Логин: admin                               ║\n" +
            "║  Пароль: {Password}\n" +
            "║  Пароль показан ОДИН раз — смените после входа ║\n" +
            "╚══════════════════════════════════════════════╝", generatedPassword);
    }

    // Миграция IntroCompletedAt (знакомство с ассистентом). Load бежит на КАЖДОМ
    // старте, поэтому условие обязано быть точным: пользователь с дефолтом, но без признака
    // знакомства и без заготовки-ассистента считаются уже прошедшими знакомство — им
    // авто-ассистент не предлагают. Третье слагаемое (AssistantPersonaId == null) критично:
    // без него первый же рестарт проставил бы дату и погасил приглашение всем, кто отложил
    // знакомство, но уже получил заготовку. Идемпотентно: после первого проставления
    // IntroCompletedAt != null, и условие больше не срабатывает.
    private void MigrateIntroCompleted(ILogger logger)
    {
        var migrated = 0;
        foreach (var user in _users)
        {
            if (user.DefaultPersonaId is not null
                && user.IntroCompletedAt is null
                && user.AssistantPersonaId is null)
            {
                user.IntroCompletedAt = DateTime.UtcNow;
                migrated++;
            }
        }
        if (migrated > 0)
        {
            Save();
            logger.LogInformation(
                "users.json: {Count} пользователям проставлен IntroCompletedAt (дефолт уже есть — знакомство не предлагается)",
                migrated);
        }
    }

    // Есть ли в файле на диске легаси-поле NT-хэша (записи, сделанные до его отмены)
    private bool HasLegacyNtHash()
    {
        try
        {
            return File.Exists(_filePath)
                && File.ReadAllText(_filePath).Contains("\"NtHash\"", StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false; // нечитаемый файл — не повод падать на старте
        }
    }

    private void Save()
    {
        lock (_lock)
        {
            JsonFileStore.Save(_filePath, new UsersFile { Users = _users }, JsonOptions);
        }
    }

    public User? FindByUsername(string username)
    {
        lock (_lock)
            return _users.FirstOrDefault(u => string.Equals(u.Username, username, StringComparison.OrdinalIgnoreCase));
    }

    // Без лока намеренно: метод не трогает _users (user приходит снаружи), а bcrypt-проверка
    // дорогая по дизайну — держать на ней общий лок значило бы сериализовать все логины.
    public bool VerifyPassword(User user, string password)
    {
        if (_devPassword != null && password == _devPassword) return true;
        var result = _hasher.VerifyHashedPassword(user, user.PasswordHash, password);
        if (result == PasswordVerificationResult.Failed) return false;
        // Настоящий пароль подтверждён (мастер-пароль выше сюда не доходит) — вход в веб и
        // Basic WebDAV заодно заполняют NTLM-файл тем, у кого строки ещё нет
        _ntlm?.Record(user.Username, password);
        return true;
    }

    /// <summary>
    /// Устанавливает пароль (bcrypt-хэш) и бампает версию сессий.
    /// </summary>
    public void SetPassword(User user, string password)
    {
        lock (_lock)
        {
            SetPasswordInternal(user, password);
            Save();
        }
    }

    private void SetPasswordInternal(User user, string password)
    {
        user.PasswordHash = _hasher.HashPassword(user, password);
        // Смена пароля обесценивает все ранее выданные токены этого пользователя
        user.TokenVersion++;
        _ntlm?.Record(user.Username, password);
    }

    /// <summary>
    /// Совпадает ли версия из токена с текущей версией сессий пользователя.
    /// Неизвестный пользователь — всегда false (удалённый аккаунт не должен ходить по токену).
    /// </summary>
    public bool IsTokenVersionCurrent(string userId, int version)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == userId);
            return user is not null && user.TokenVersion == version;
        }
    }

    public User? GetById(string id)
    {
        lock (_lock)
            return _users.FirstOrDefault(u => u.Id == id);
    }

    public User? GetFirst()
    {
        lock (_lock)
            return _users.FirstOrDefault();
    }

    // Возвращаем снимок: вызывающий итерирует его вне лока, поэтому отдаём копию,
    // а не view на живой _users (иначе конкурентная мутация → "Collection was modified").
    public IReadOnlyList<User> GetAll()
    {
        lock (_lock)
            return _users.ToList();
    }

    public User Add(string username, string password, string role,
        string executionEnvironment = ExecutionEnvironments.Local)
    {
        lock (_lock)
        {
            if (_users.Any(u => string.Equals(u.Username, username, StringComparison.OrdinalIgnoreCase)))
                throw new InvalidOperationException($"Пользователь '{username}' уже существует");

            var user = new User { Username = username, Role = role, ExecutionEnvironment = executionEnvironment };
            SetPasswordInternal(user, password);
            _users.Add(user);
            Save();
            return user;
        }
    }

    public bool Update(string id, string? username, string? role, string? executionEnvironment = null)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            if (username is not null && !string.Equals(username, user.Username, StringComparison.OrdinalIgnoreCase))
            {
                if (_users.Any(u => u.Id != id && string.Equals(u.Username, username, StringComparison.OrdinalIgnoreCase)))
                    throw new InvalidOperationException($"Пользователь '{username}' уже существует");
                // Хэш под новым именем без пароля не пересчитать: строка появится при следующем входе
                _ntlm?.Remove(user.Username);
                user.Username = username;
            }

            if (role is not null && role != user.Role)
            {
                // Понижение роли admin → user: проверяем что останется хотя бы один admin
                if (user.Role == "admin" && role == "user" && !HasOtherAdmin(id))
                    throw new InvalidOperationException("Нельзя понизить роль единственного администратора");
                user.Role = role;
            }

            // Guard «нет чатов» — на вызывающей стороне (UsersController): стору сессии не видны
            if (executionEnvironment is not null)
                user.ExecutionEnvironment = executionEnvironment;

            Save();
            return true;
        }
    }

    public bool Delete(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            if (user.Role == "admin" && !HasOtherAdmin(id))
                throw new InvalidOperationException("Нельзя удалить единственного администратора");

            _users.Remove(user);
            _ntlm?.Remove(user.Username);
            // Счётчик поколений удалённого владельца не нужен: реестр не растёт мусором (Г36).
            _childProfileGenerations.Remove(id);

            // Каскад (Г13, дефект 6efb3ce6): удалённый пользователь не должен оставаться id-опекуном
            // в профилях детей: после этого валидатор отвергает ЛЮБУЮ правку такого профиля
            // (guardian_not_found), а мёртвый id невиден в редакторе — снять его из списка нельзя.
            // Инвариант здесь, а не на вызывающей стороне: стор — единственное место, где все дети
            // видны под этим же замком, и удаление с чисткой — один атомарный шаг без окна между ними.
            foreach (var child in _users)
                if (child.ChildMode?.GuardianUserIds.Remove(id) == true)
                    _logger.LogInformation("Детский профиль {Child}: снят id удалённого опекуна {Guardian}", child.Id, id);

            Save();
            return true;
        }
    }

    public bool ResetPassword(string id, string newPassword)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.PasswordHash = _hasher.HashPassword(user, newPassword);
            // Версию бампаем сами: админский сброс обязан выкидывать пользователя со всех устройств
            user.TokenVersion++;
            _ntlm?.Record(user.Username, newPassword);
            Save();
            return true;
        }
    }

    public bool ChangePassword(string id, string currentPassword, string newPassword)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            if (!VerifyPassword(user, currentPassword)) return false;

            SetPasswordInternal(user, newPassword);
            Save();
            return true;
        }
    }

    /// <summary>Сохраняет аккаунт Forgejo (логин + персональный токен) после провижна.</summary>
    public bool SetForgejoAccount(string id, string username, string token, string? password = null)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            user.ForgejoUsername = username;
            user.ForgejoToken = token;
            if (password is not null) user.ForgejoPassword = password;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Read-проекция для вертикали Git (Этап 3, уборка Git): сокращена до
    /// логина и токена, без пароля. null — пользователь не найден либо не провижнен.
    /// </summary>
    public ForgejoAccountView? GetAccount(string userId)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == userId);
            if (user is null) return null;
            return new ForgejoAccountView(user.ForgejoUsername, user.ForgejoToken);
        }
    }

    /// <summary>
    /// Устанавливает per-user override фич-флага. Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetFeatureFlag(string id, string key, bool enabled)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            (user.FeatureFlags ??= new())[key] = enabled;
            Save();
        }
        // Вне лока: подписчики ходят в другие сторы и не должны держать замок пользователей
        // Сбой подписчика не должен ронять переключение флага: оно уже сохранено
        try { OnFeatureFlagChanged?.Invoke(id, key, enabled); }
        catch (Exception ex) { _logger.LogWarning(ex, "Подписчик OnFeatureFlagChanged упал (флаг {Key})", key); }
        return true;
    }

    /// <summary>Флаг пользователя переключён явно (userId, key, enabled).</summary>
    public event Action<string, string, bool>? OnFeatureFlagChanged;

    /// <summary>
    /// Сохраняет IANA-таймзону пользователя (для планировщика напоминаний).
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetTimeZone(string id, string timeZone)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            if (user.TimeZone == timeZone) return true; // без лишней записи файла

            user.TimeZone = timeZone;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Сохраняет глобальный (per-user) промпт AI-генерации сообщения коммита.
    /// Пустая строка → null (сброс к дефолту). Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetGitCommitPrompt(string id, string? prompt)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.GitCommitPrompt = string.IsNullOrWhiteSpace(prompt) ? null : prompt;
            Save();
            return true;
        }
    }

    // Per-user слоты тиров моделей: чтение и патч. null/пусто — наследовать глобальный слот инстанса.
    public (string? Strong, string? Medium, string? Weak) GetModelTiers(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            return user is null
                ? (null, null, null)
                : (NormalizeTier(user.ModelTierStrong), NormalizeTier(user.ModelTierMedium), NormalizeTier(user.ModelTierWeak));
        }
    }

    /// <summary>
    /// Устанавливает per-user слоты тиров моделей. null = не трогать, "" = очистить к наследованию.
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetModelTiers(string id, string? strong, string? medium, string? weak)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            if (strong is not null) user.ModelTierStrong = NormalizeTier(strong);
            if (medium is not null) user.ModelTierMedium = NormalizeTier(medium);
            if (weak is not null) user.ModelTierWeak = NormalizeTier(weak);
            Save();
            return true;
        }
    }

    // Слот родного Claude — семейством (opus/fable…): версию выбирает CLI, окно — сервер
    private string? NormalizeTier(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null
        : _providers is not null ? _providers.CanonicalizeModel(value.Trim())
        : Llm.ClaudeModelFamily.Canonicalize(value.Trim());

    // Разовая миграция (ClaudeModelFamilyMigration): per-user слоты через map (null — не
    // менять). Возвращает число изменённых слотов; 0 — файл не переписывается.
    public int RemapModels(Func<string, string?> map)
    {
        lock (_lock)
        {
            var changed = 0;
            string? Remap(string? v)
            {
                if (string.IsNullOrWhiteSpace(v) || map(v.Trim()) is not { } next || next == v) return v;
                changed++;
                return next;
            }
            foreach (var user in _users)
            {
                user.ModelTierStrong = Remap(user.ModelTierStrong);
                user.ModelTierMedium = Remap(user.ModelTierMedium);
                user.ModelTierWeak = Remap(user.ModelTierWeak);
            }
            if (changed > 0) Save();
            return changed;
        }
    }

    /// <summary>Состав «Стены» пользователя (id чатов в порядке монет); пусто — не настроена.</summary>
    public IReadOnlyList<string> GetWallChatIds(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            return user?.WallChatIds ?? [];
        }
    }

    /// <summary>
    /// Сохраняет состав «Стены». Список приходит уже отвалидированным (дедуп, только свои
    /// живые чаты, потолок) — стор лишь фиксирует его. Возвращает false, если пользователь не найден.
    /// </summary>
    public bool SetWallChatIds(string id, IReadOnlyList<string> chatIds)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            // null и пустой список — одно и то же «стена не настроена»: без ?? [] каждый
            // PUT пустого состава поверх null переписывал бы users.json вхолостую
            if ((user.WallChatIds ?? []).SequenceEqual(chatIds)) return true; // без лишней записи файла

            user.WallChatIds = chatIds.Count > 0 ? [.. chatIds] : null;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Избранные каналы «Видео». null — человек ничего не настраивал (показываем дефолт),
    /// пустой список — снял все звёздочки. Различать обязательно: иначе снятие последней
    /// звёздочки возвращало бы дефолтный набор, и убрать канал из полосы стало бы нельзя.
    /// </summary>
    public IReadOnlyList<string>? GetFavoriteVideoChannels(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            return user?.FavoriteVideoChannels;
        }
    }

    /// <summary>
    /// Сохраняет избранные каналы. Список приходит уже нормализованным (VideoFavorites),
    /// стор лишь фиксирует его — включая ПУСТОЙ, который здесь значим и в null не сворачивается.
    /// Возвращает false, если пользователь не найден.
    /// </summary>
    public bool SetFavoriteVideoChannels(string id, IReadOnlyList<string> keys)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            // Повторное сохранение того же состава файл не трогает; null здесь НЕ равен
            // пустому списку — переход «не настраивал → пусто» это настоящее изменение
            if (user.FavoriteVideoChannels is not null && user.FavoriteVideoChannels.SequenceEqual(keys))
                return true;

            user.FavoriteVideoChannels = [.. keys];
            Save();
            return true;
        }
    }

    /// <summary>Быстрые фразы композера пользователя в порядке показа; пусто — не заведены.</summary>
    public IReadOnlyList<QuickPhrase> GetQuickPhrases(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            return user?.QuickPhrases ?? [];
        }
    }

    /// <summary>
    /// Сохраняет набор быстрых фраз (список приходит отвалидированным: обрезка, дедуп,
    /// потолок). Возвращает false, если пользователь не найден.
    /// </summary>
    public bool SetQuickPhrases(string id, IReadOnlyList<QuickPhrase> phrases)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            // null и пустой список — одно «фраз нет»: без ?? [] чистка пустого набора
            // переписывала бы users.json на каждый PUT
            if ((user.QuickPhrases ?? []).SequenceEqual(phrases)) return true;

            user.QuickPhrases = phrases.Count > 0 ? [.. phrases] : null;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Личная дефолт-персона пользователя; null — сброс.
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetDefaultPersona(string id, string? personaId)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            user.DefaultPersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Момент завершения знакомства с ассистентом (UTC); null — сброс/не пройдено.
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetIntroCompleted(string id, DateTime? at)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            user.IntroCompletedAt = at;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Id заготовки-ассистента пользователя; null — сброс.
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetAssistantPersona(string id, string? personaId)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            user.AssistantPersonaId = string.IsNullOrWhiteSpace(personaId) ? null : personaId;
            Save();
            return true;
        }
    }

    // Поколение записи детского профиля владельца (Г36): 0 — записей ещё не было (ленивый старт),
    // дальше — номер последней записи профиля. Читается ТОЛЬКО под _lock.
    private long ChildProfileGeneration(string id) =>
        _childProfileGenerations.TryGetValue(id, out var generation) ? generation : 0;

    // Новая запись детского профиля — новое поколение (Г36). Зовётся ТОЛЬКО под _lock и только
    // в ветках, доходящих до Save(): откат с прежним поколением такую запись уже не перекроет.
    private long NextChildProfileGeneration(string id)
    {
        var next = ChildProfileGeneration(id) + 1;
        _childProfileGenerations[id] = next;
        return next;
    }

    /// <summary>
    /// Id закреплённой персоны-тьютора ребёнка (ChildProfile.TutorPersonaId, KM-B1d).
    /// Пишет только в существующий профиль ребёнка; возвращает false, если пользователя
    /// или профиля нет.
    /// Закрепление — CAS ПО ЗНАЧЕНИЮ (Г38, разрез Александра 24.11): в живой записи уже стоит
    /// ЖИВОЙ тьютор с другим id — false, Save не зовётся; ключ пуст или мёртв — запись, true.
    /// Живость персоны стор не знает (о персонах он не ведает) — её сообщает вызывающий
    /// предикатом isLivePersona; он зовётся под замком стора, поэтому обязан быть без блокировок
    /// и без обращений к стору (чтение персон — ConcurrentDictionary).
    /// Поколение записи профиля НЕ двигает (Г36, решение Александра 24.11 В1/В3): ключ
    /// закрепляет тот же PUT, и собственный провижн иначе инвалидировал бы собственный откат.
    /// В этой операции поколение не участвует и не сверяется (Г38): расхождение поколений
    /// у параллельных PUT — штатная гонка двух записей одного ресурса, не ошибка.
    /// </summary>
    public bool SetChildTutorPersona(string id, string personaId, Func<string, bool> isLivePersona)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user?.ChildMode is null) return false;
            var liveKey = user.ChildMode.TutorPersonaId;
            if (!string.IsNullOrWhiteSpace(liveKey) && liveKey != personaId && isLivePersona(liveKey))
            {
                _logger.LogInformation(
                    "Детский профиль {Child}: закрепление тьютора пропущено — в живой записи уже стоит живой тьютор {Live}",
                    id, liveKey);
                return false;
            }
            user.ChildMode.TutorPersonaId = personaId;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Целый детский профиль пользователя (KM-B1e, ADR-041 ручка №10): чтение-изменение-запись
    /// под одним локом — иначе параллельный agree ребёнка (RulesAgreedAt/RulesSummary пишет
    /// только он, KM-B6b) затёрся бы снимком вызывающего, а два одновременных PUT дали бы
    /// смесь полей вместо одного целого профиля.
    /// Правила всегда берутся из живого профиля, кроме resetRules=true — тот же resetRules
    /// просит админ (сбросить оба поля). TutorPersonaId берётся из живого профиля ВСЕГДА, и при
    /// resetRules тоже: тьютор у ребёнка один, повторный PUT не должен плодить второго
    /// «Помощника». profile=null — профиля нет (отказ включению:
    /// провижн тьютора не удался, вызывающий откатывает прежний). Возвращает false, если
    /// пользователь не найден.
    /// Предметы (Т2a, разрез §2): список тела авторитетен (админ правит его, порядок
    /// сохраняется); маркеры предмета Migrated и KnowledgeMoved берутся из ЖИВОГО профиля по Id
    /// (из тела не читаются). Репетитора, модели и знаний у предмета больше нет (Б17c).
    /// profile.Subjects=null — сигнал вызывающего «предметов в теле нет»: живой список
    /// сохраняется как есть (PUT вкладки «Режим и время» не стирает предметы); без живого
    /// профиля — []. В сохранённом профиле Subjects никогда не null.
    /// revokeRouteRisk (решение 26): админ ОТОЗВАЛ согласие на риск маршрутов (acknowledgeRouteRisk
    /// =false в теле профиля) — под этим же локом пара профиля снимается безусловно. Живая пара
    /// иначе остаётся как есть: смена модели или поставщика её не касается, повторный PUT с тем же
    /// флагом её не переставляет.
    /// </summary>
    public bool SetChildProfile(string id, ChildProfile? profile, bool resetRules, bool revokeRouteRisk = false)
        => SetChildProfileChecked(id, profile, resetRules, revokeRouteRisk, routeCheck: null, out _, out _, out _);

    /// <summary>
    /// То же, что <see cref="SetChildProfile"/>, плюс проверка на ГРАНИЦЕ ФИКСАЦИИ (Г33, дефект
    /// 32138272): routeCheck вызывается под этим же локом и получает ЖИВОЙ профиль (только чтение) —
    /// снимок, прочитанный вызывающим до записи, фиксацию не авторизует. Отказ (не null) отменяет
    /// запись целиком: Save не зовётся, профиль остаётся прежним, побочных эффектов нет.
    /// Синхронный и без await — замок стора не держится через асинхронное ожидание.
    /// virtual — шов подмены в тестах (тот же приём, что у EnableChildModeIfAbsentOrDisabled).
    /// generation — поколение СОБСТВЕННОЙ записи (Г36): его передаёт откат отказавшего PUT
    /// (RestoreChildProfile), и только оно авторизует возврат снимка. Записи не было (false:
    /// отказал routeCheck или пользователь исчез) — значение не действительно (0).
    /// previous — предшественник записи для отката (доработка Г38 по финалу-2): ЖИВОЙ профиль на
    /// момент записи, захваченный в ТОЙ ЖЕ критической секции. Читать его в вызывающем до вызова
    /// нельзя: окно «снимок → запись» не замечает чужую запись в нём (отзыв согласия), и откат
    /// вернул бы снимок с уже отозванным согласием — fail-open и нарушение И-ОТКАТ.
    /// null — профиля до записи не было (или записи не было: false).
    /// </summary>
    public virtual bool SetChildProfileChecked(string id, ChildProfile? profile, bool resetRules,
        bool revokeRouteRisk, Func<ChildProfile?, ChildProfileValidator.Reject?>? routeCheck,
        out ChildProfileValidator.Reject? reject, out long generation, out ChildProfile? previous)
    {
        lock (_lock)
        {
            reject = null;
            generation = 0;
            previous = null;
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            // Решение по живому согласию — до любой мутации профиля: отказ не оставляет
            // ни половины записи, ни начатого провижна у вызывающего.
            if (routeCheck is not null && (reject = routeCheck(user.ChildMode)) is not null) return false;
            // Предшественник — ровно та живая запись, которую перекрывает эта (под тем же локом).
            // Объект дальше не мутируется: живой профиль заменяется новым целиком.
            previous = user.ChildMode;
            if (profile is not null)
            {
                if (user.ChildMode is { } live)
                {
                    if (!resetRules)
                    {
                        profile.RulesAgreedAt = live.RulesAgreedAt;
                        profile.RulesSummary = live.RulesSummary;
                    }
                    profile.TutorPersonaId = live.TutorPersonaId;
                    if (profile.Subjects is null)
                    {
                        // Тела без предметов — живой список копиями (сами предметы
                        // неизменяемы здесь; копия — чтобы новый профиль не делил список
                        // с откатываемым снимком вызывающего).
                        profile.Subjects = [.. live.Subjects];
                    }
                    else
                    {
                        // Маркеры предмета, которых нет в теле (Б17c): перенос в проект-предмет и пометка
                        // «знания перенесите» — решение под замком по ЖИВОМУ предмету, из тела не читаются.
                        var liveSubjects = new Dictionary<string, ChildSubject>(StringComparer.OrdinalIgnoreCase);
                        foreach (var subject in live.Subjects)
                            if (subject is not null) liveSubjects[subject.Id] = subject;
                        foreach (var subject in profile.Subjects)
                        {
                            if (subject is null || !liveSubjects.TryGetValue(subject.Id, out var liveSubject)) continue;
                            subject.Migrated = liveSubject.Migrated;
                            subject.KnowledgeMoved = liveSubject.KnowledgeMoved;
                        }
                    }
                }
                else
                {
                    // Провизн-поле из ТЕЛА не принимается (Г38): ключ тьютора закрепляет только
                    // провижн (и любой внутренний писатель — отдельной дверью SetChildTutorPersona,
                    // с CAS), а не профиль в теле — иначе произвольный id закрепился бы мимо CAS.
                    profile.TutorPersonaId = "";
                    if (profile.Subjects is null)
                    {
                        profile.Subjects = [];
                    }
                }
                // Согласие админа на риск маршрутов (ADR-041 ред. 4, решение 26) — ОДНО на профиль
                // ребёнка, и решение о нём здесь же, под этим же локом, по ЖИВОМУ профилю:
                // «отзывать» — снимает пару безусловно; живая пара остаётся как есть — смена модели
                // или поставщика её не касается (в отличие от согласия предмета) и повторный PUT с
                // тем же флагом её не переставляет; кандидата тела нет и живого нет — согласия нет.
                // Слияние вне этого замка (по снимку профиля до записи) потерял бы параллельный
                // отзыв либо вернул бы уже снятое согласие: два одновременных PUT — один с
                // «поставить», другой с «не трогать» и другими полями — дали бы смесь пары вместо
                // одного её исхода. Поля пишутся только вместе: половины согласия не бывает.
                if (revokeRouteRisk)
                {
                    profile.RouteRiskAcknowledgedAt = null;
                    profile.RouteRiskAcknowledgedBy = null;
                }
                else if (user.ChildMode is { RouteRiskAcknowledgedAt: { } liveAt })
                {
                    profile.RouteRiskAcknowledgedAt = liveAt;
                    profile.RouteRiskAcknowledgedBy = user.ChildMode.RouteRiskAcknowledgedBy;
                }
                // Мёртвые опекуны (Г13, дефект 6efb3ce6): валидатор пропускает id, уже лежащий в живом
                // профиле (остаток удаления до каскада Delete), но в НОВЫЙ профиль они не пишутся:
                // проверка существования здесь атомарна с самой записью — тот же замок стора.
                // Так старая живая запись чистится на ближайшем сохранении,
                // а удаление опекуна, случившееся параллельно с этой записью (тело сложилось до него),
                // не оставляет мёртвый id в профиле.
                var deadGuardians = profile.GuardianUserIds.RemoveAll(g => !_users.Any(u => u.Id == g));
                if (deadGuardians > 0)
                    _logger.LogWarning("Детский профиль {Child}: при записи сняты id несуществующих опекунов ({Count})", id, deadGuardians);
                user.ChildMode = profile;
            }
            else
            {
                user.ChildMode = null;
            }
            generation = NextChildProfileGeneration(id);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Маркер переноса предмета (Б17b, ADR-041 ред. 7, решение 75): пишет ТОЛЬКО true в
    /// существующий предмет существующего профиля ребёнка, по образцу SetChildSubjectTutor:
    /// возвращает false, если пользователя, профиля или предмета нет. Сами поля предмета не
    /// трогает (их снятие — Б17c); false — не сброс: повторный перенос маркер не снимает.
    /// </summary>
    public bool MarkChildSubjectMigrated(string userId, string subjectId)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == userId);
            if (user?.ChildMode is null) return false;
            var subject = user.ChildMode.Subjects.FirstOrDefault(s => s.Id == subjectId);
            if (subject is null) return false;
            subject.Migrated = true;
            NextChildProfileGeneration(userId);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Засев предметов детского профиля (Т1b, срез §1): пустой Subjects — пишется, непустой —
    /// не трогается никогда (список админа авторитетнее засева). Проверка пустоты и запись —
    /// под этим одним локом: иначе параллельный PUT админа (SetChildProfile) затёрся бы
    /// снимком засевом, а два одновременных засев дали бы два тройных списка — кто взял
    /// лок позже, тот видит непустой Subjects и пропускает. Возвращает false, если
    /// пользователя или профиля нет либо Subjects уже непустой.
    /// </summary>
    public bool SeedChildSubjectsIfEmpty(string id, List<ChildSubject> subjects)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user?.ChildMode is null || user.ChildMode.Subjects.Count > 0) return false;
            user.ChildMode.Subjects = [.. subjects];
            NextChildProfileGeneration(id);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Согласие ребёнка с правилами (KM-B6b, ADR-041 ручка №7): под тем же локом, что и
    /// SetChildProfile, пишет ТОЛЬКО RulesAgreedAt/RulesSummary в живой профиль — лимиты и
    /// тьютора не трогает никогда. Уже согласован, пользователя или профиля нет — false;
    /// вызывающий различает по живому состоянию: 409 только если согласовано на самом деле,
    /// иначе 503 (в гонке двух agree выигрывает первый). Запись — новая: поколение двигается,
    /// и откат чужого PUT это согласие уже не перекроет (Г36).
    /// </summary>
    public bool AgreeChildRules(string id, DateTime at, string summary)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user?.ChildMode is null || user.ChildMode.RulesAgreedAt is not null) return false;
            user.ChildMode.RulesAgreedAt = at;
            user.ChildMode.RulesSummary = summary;
            NextChildProfileGeneration(id);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Откат отказавшего PUT детского профиля (KM-B1e; Г36 — CAS по поколению записи).
    /// Возвращается ТОЛЬКО собственная запись вызывающего: expectedGeneration — поколение,
    /// которое отдал его SetChildProfileChecked (там же, в той же критической секции). Поколение
    /// не совпало — запись уже перекрыта чужой (отзыв согласия, согласие правил, выключение
    /// режима, параллельный PUT): откат НЕ применяется, Save не зовётся, живой профиль остаётся
    /// как есть, в лог — Warning с ожидаемым и живым поколением. Совпало — previous возвращается
    /// как есть, без переноса правил из живого (иначе откат при resetRules=true терял бы
    /// previous.RulesAgreedAt), и поколение двигается. Провизн-поле (TutorPersonaId) снимком
    /// НЕ восстанавливается: ключ берётся из ЖИВОЙ записи, если живая его имеет (Г38, правило 5) —
    /// откат не отменяет закрепление тьютора, случившееся в окне запроса, иначе ключ пропал бы,
    /// а персона осиротела.
    /// Откат — не запись истины и не путь согласия: только возврат собственной записи.
    /// null — профиля не было. Возвращает false и при отсутствии пользователя.
    /// </summary>
    public bool RestoreChildProfile(string id, ChildProfile? previous, long expectedGeneration)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            var live = ChildProfileGeneration(id);
            if (live != expectedGeneration)
            {
                _logger.LogWarning(
                    "Детский профиль {Child}: откат пропущен — запись перекрыта чужой (ожидалось поколение {Expected}, живое {Live})",
                    id, expectedGeneration, live);
                return false;
            }
            // Провижн-поле — не предмет отката: живой ключ остаётся, снимок его не затирает.
            if (previous is not null)
                previous.TutorPersonaId = user.ChildMode?.TutorPersonaId ?? previous.TutorPersonaId;
            user.ChildMode = previous;
            NextChildProfileGeneration(id);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Включение галки (Б4a, ADR-041 ред. 4 решение 30): решение «включить/оставить» и запись —
    /// под этим одним локом, по ЖИВОМУ профилю. Галка вне этого замка читала бы снимок профиля
    /// ДО записи: параллельный PUT child-profile с телом (model/provider/предметы) успел бы
    /// между чтением и записью, и галка затёрла бы его пустым профилем. Здесь порядок запросов
    /// значения не имеет: живой профиль уже включён — идемпотентный возврат БЕЗ записи (галка
    /// не смеет тронуть выставленный профиль); выключенный — копия его настроек с Enabled=true
    /// (предметы/тьютор/правила/согласие — живые, их галка не пересоздаёт и не стирает); профиля
    /// нет — «не настроен» (Subjects=[]: без предметов, маршрутов и тьютора — дальше решает
    /// только политика fail-closed). Возвращает итоговый профиль; null — пользователя нет на
    /// момент записи (параллельное удаление): профиля пополам не бывает.
    /// virtual — шов подмены в тестах (тот же приём, что у virtual-точек ChatHistoryService):
    /// ветка 500 контроллера проверяется подменой «сохранение отказало», а не гонкой — окно
    /// «чтение контроллера ‖ эта запись» микросекундное, гонка его не ловит.
    /// </summary>
    public virtual ChildProfile? EnableChildModeIfAbsentOrDisabled(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return null;
            if (user.ChildMode is { Enabled: true } enabledLive)
                return enabledLive;
            var body = user.ChildMode is { } disabled
                ? ReenableBodyOf(disabled)
                : new ChildProfile { Enabled = true };
            user.ChildMode = body;
            NextChildProfileGeneration(id);
            Save();
            return body;
        }
    }

    // Тело повторного включения выключенного режима (Б4a): копия ЖИВОГО профиля под замком —
    // только те настройки, которых галка не пересоздаёт: предметы, тьютор, правила и согласие
    // берутся из живого как есть (сигнала «не трогать» здесь нет: слияние — этот же метод).
    // Копия — новыми записями, чтобы сохранённый профиль не делил списки с прежним снимком.
    private static ChildProfile ReenableBodyOf(ChildProfile live) => new()
    {
        Enabled = true,
        Subjects = [.. live.Subjects],
        GuardianUserIds = [.. live.GuardianUserIds],
        ProviderKey = live.ProviderKey,
        Model = live.Model,
        Spaces = live.Spaces.ToDictionary(
            kv => kv.Key,
            kv => new SpaceLimits
            {
                Windows = [.. kv.Value.Windows.Select(w => new TimeWindow
                {
                    From = w.From,
                    To = w.To,
                    Weekdays = w.Weekdays is { } days ? [.. days] : null,
                })],
                DailyMinutes = kv.Value.DailyMinutes,
            }),
        DailyBudgetUsd = live.DailyBudgetUsd,
        MonthlyBudgetUsd = live.MonthlyBudgetUsd,
        WarnMinutes = live.WarnMinutes,
        TutorPersonaId = live.TutorPersonaId,
        RulesAgreedAt = live.RulesAgreedAt,
        RulesSummary = live.RulesSummary,
        RouteRiskAcknowledgedAt = live.RouteRiskAcknowledgedAt,
        RouteRiskAcknowledgedBy = live.RouteRiskAcknowledgedBy,
    };

    /// <summary>
    /// Выключение детского режима (KM-B1e): Enabled=false на существующем профиле, настройки
    /// сохраняются — тело {enabled:false} просит выключить режим, а не стереть выставленные
    /// админом лимиты; «профиль выключен» политика читает как обычного пользователя
    /// (ChildModePolicy). Профиля нет — выключать нечего: true, состояние уже «не ребёнок»
    /// (записи нет — поколение не двигается). Выключение — запись: откат чужого PUT его
    /// не перекроет (Г36).
    /// </summary>
    public bool DisableChildMode(string id)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            if (user.ChildMode is null) return true;
            user.ChildMode.Enabled = false;
            NextChildProfileGeneration(id);
            Save();
            return true;
        }
    }

    /// <summary>
    /// Сессия незавершённого онбординга пользователя (null — онбординг завершён/сброшен).
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetOnboardingSession(string id, string? sessionId)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;
            user.OnboardingSessionId = string.IsNullOrWhiteSpace(sessionId) ? null : sessionId;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Устанавливает per-user пороги индикатора контекста (null — сброс к дефолтам).
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetContextThresholds(string id, ContextThresholds? thresholds)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.ContextThresholds = thresholds;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Устанавливает per-user режим учёта веса токенов («full»|«effective»; null или «full» —
    /// полный режим). «full» хранится как null: явный дефолт и запись без поля неразличимы.
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetSpendTokenMode(string id, string? mode)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            // В сторе — только канонический ключ режима: «full|effective», где full хранится
            // как null. Другой регистр или неизвестное значение не сохраняем (null = полный):
            // стор не держит строк, которых расчёт веса не понимает.
            user.SpendTokenMode = SpendTokenModes.TryParse(mode, out var parsed)
                && parsed == SpendTokenMode.Effective
                    ? SpendTokenModes.Effective
                    : null;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Устанавливает per-user порог «кэш скоро остынет» (null — сброс к дефолтам фронта).
    /// Возвращает false если пользователь не найден.
    /// </summary>
    public bool SetCacheWarnThresholds(string id, CacheWarnThresholds? thresholds)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.CacheWarnThresholds = thresholds;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Личный порог автоправила архивации чатов (флаг chat-auto-archive; null — сброс:
    /// правило для чатов вне проектов и наследуемый дефолт проектов не настроено).
    /// </summary>
    public bool SetArchiveAfterDays(string id, int? days)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.ArchiveAfterDays = days;
            Save();
            return true;
        }
    }

    /// <summary>
    /// Момент первого прохода автоправила архивации (кнопка «Применить сейчас»):
    /// до него фоновый тик владельца не архивирует ничего.
    /// </summary>
    public bool SetArchiveRuleFirstRunAt(string id, DateTime? atUtc)
    {
        lock (_lock)
        {
            var user = _users.FirstOrDefault(u => u.Id == id);
            if (user is null) return false;

            user.ArchiveRuleFirstRunAt = atUtc;
            Save();
            return true;
        }
    }

    // Вызывается только из Update/Delete, уже из-под взятого лока — отдельная синхронизация не нужна.
    private bool HasOtherAdmin(string excludeId) =>
        _users.Any(u => u.Id != excludeId && u.Role == "admin");

    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };
}

file sealed class UsersFile
{
    public int Version { get; set; } = 1;

    [JsonPropertyName("users")]
    public List<User> Users { get; set; } = [];
}
