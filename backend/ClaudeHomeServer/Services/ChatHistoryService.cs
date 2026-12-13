using System.Text.Json;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

public class ChatHistoryService
{
    private readonly string _basePath;
    // Строковый контракт enum'ов тот же, что на SignalR/MVC (Program.cs): PromptCacheMissReason
    // в PromptCache обязан сериализоваться одинаково и в history.json, и в хабе — без конвертера
    // история отдавала число. Числовые значения старых записий конвертер читает обратно.
    private static readonly JsonSerializerOptions _opts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
        // B1 (волна 3 «Быстродействие чатов»): у дефолтного энкодера любой не-ASCII уходит в
        // \uXXXX — кириллическая буква стоит 6 байт вместо 2 в UTF-8. Прежний замер W3-0a на
        // продовом снимке (68 МиБ файла при ~24 МиБ содержимого) невалиден и оставлен только как
        // история: см. пересчёт на синтетике в docs/research/chat-perf-wave3-w3-0-2026-12-01.md.
        // В проде файл читает только
        // System.Text.Json через этот сервис (скрипты замеров — не потребитель формата),
        // в HTML/JS он не встраивается — «Unsafe» в имени
        // ровно про HTML-контекст, которого здесь нет; та же логика, что у TaskManager.SaveOptions.
        // Дефолт JsonFileStore не тронут (он общий для несвязанных сторов); отпечатки хвоста
        // (ChatHistoryTail.FpOptions) считаются без Encoder и от этой правки не меняются.
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    // Read-only LRU холодных чтений (H3). Бюджеты — из разреза chat-perf-wave2, числа ждут
    // решения Андрея: History:ReadCacheBudgetMiB (256) и History:ReadCacheMaxFileMiB (20).
    // Бюджет 0 — кэш выключен; мусорное значение конфига читается как дефолт (описка
    // конфига не должна ломать чтение истории).
    private const int DefaultReadCacheBudgetMiB = 256;
    private const int DefaultReadCacheMaxFileMiB = 20;
    private readonly ChatHistoryReadCache _readCache;

    // Шов поиска по чатам (CS-3): ОПОЦИОНАЛЬНАЯ зависимость — null при выключенной
    // подсистеме или в тестах без неё; запись идёт ровно как раньше. Вызов — только
    // enqueue ключа (контракт IChatSearchChangeSink): без SQLite, файла и await здесь.
    private readonly ClaudeHomeServer.Services.ChatSearch.IChatSearchChangeSink? _chatSearch;

    public ChatHistoryService(
        IConfiguration config,
        ClaudeHomeServer.Services.ChatSearch.IChatSearchChangeSink? chatSearch = null)
    {
        var dataDir = Path.GetDirectoryName(
            config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json"))
            ?? Path.Combine(AppContext.BaseDirectory, "data");
        _basePath = Path.Combine(dataDir, "sessions");
        _readCache = new ChatHistoryReadCache(
            ConfigInt(config, "History:ReadCacheBudgetMiB", DefaultReadCacheBudgetMiB),
            ConfigInt(config, "History:ReadCacheMaxFileMiB", DefaultReadCacheMaxFileMiB));
        _chatSearch = chatSearch;
    }

    private static int ConfigInt(IConfiguration config, string key, int fallback) =>
        int.TryParse(config[key], out var v) && v >= 0 ? v : fallback;

    // Настоящий async (H3): файл читается File.ReadAllTextAsync (FileStream/ReadAsync под ним),
    // поток вызывающего не блокируется. Провал чтения или разбора всего массива — откат на
    // прежний синхронный лестничный путь JsonFileStore (.partial-копия, .corrupt, бэкапы):
    // семантика повреждённого файла не меняется, редкий путь остаётся синхронным.
    public virtual async Task<List<StoredMessage>> LoadAsync(string claudeSessionId)
    {
        var messages = DeserializeMessages(await LoadRawAsync(GetPath(claudeSessionId)));
        NormalizeColdCards(messages);
        return messages;
    }

    // Чтение ТОЛЬКО на просмотр (холодный GetHistoryAsync без живого аккумулятора): через
    // read-only LRU. Хит — разделяемый неизменяемый снимок; мисс — настоящее async-чтение,
    // снимок публикуется только при неизменной версии файла (проверка до/после чтения:
    // гонка с записью не публикует stale). Писающие пути (гидратация аккумулятора,
    // append/backfill, правка карточек) обязаны звать LoadAsync: им нужен мутабельный
    // список, а не разделяемый снимок. Доступ к чату (owner/visible) — забота вызывающего
    // ДО этого метода: кэш ключуется csid и не может сделать скрытый чат видимым.
    // Контракт read-only распространяется и на элементы возвращаемого списка (хвост H3,
    // ревью ee5a5d2f №5): при хите это те же объекты StoredMessage, разделяемые с другими
    // читателями кэша, — вызывающий обязан их НЕ мутировать; нужна мутация — её путь LoadAsync.
    public async Task<IReadOnlyList<StoredMessage>> LoadReadOnlyAsync(string claudeSessionId)
    {
        var path = GetPath(claudeSessionId);
        if (_readCache.Disabled) return await LoadAsync(claudeSessionId);

        var version = HistoryFileVersion.Of(path);
        if (version is null) return await LoadAsync(claudeSessionId); // истории ещё нет — пустое, без публикации
        if (_readCache.TryGet(claudeSessionId, version, out var cached)) return cached;

        var messages = await LoadAsync(claudeSessionId);
        // Версия после чтения: файл менялся, пока мы читали, — снимок мог быть снят
        // с середины записи. Отдаём его вызывающему (это всё, что на диске в начале
        // чтения), но в кэш не публикуем: следующий читатель перечитает свежую версию.
        if (HistoryFileVersion.Of(path) == version)
            return _readCache.PutAndSnapshot(claudeSessionId, version, messages);
        return messages;
    }

    // Для тестов: сколько снимков опубликовано (в проде не читается)
    internal int ObservedReadCacheCount => _readCache.Count;

    // Сырой массив записей с диска: async-чтение + разбор всего массива в JsonElement'ы.
    // Любой провал (нет файла, IO, битый JSON) — через прежний синхронный JsonFileStore.Load:
    // он даёт ровно те же результаты, что давал весь прежний LoadAsync, включая откат на бэкап.
    private static async Task<List<JsonElement>?> LoadRawAsync(string path)
    {
        try
        {
            var json = await File.ReadAllTextAsync(path);
            return JsonSerializer.Deserialize<List<JsonElement>>(json, _opts);
        }
        // Любое исключение, не только IO/JSON (хвост H3, ревью ee5a5d2f №3): и прежний
        // JsonFileStore.Load гасил Exception и тихо отдавал пустой список — неизвестная
        // ошибка десериализации (например, NotSupportedException конвертера) не должна
        // вылетать наружу из LoadAsync вместо «пусто + откат на синхронный путь».
        catch (Exception)
        {
            return JsonFileStore.Load<List<JsonElement>>(path, _opts);
        }
    }

    // Читаем историю поэлементно, а не целиком как List<StoredMessage>: у старых чатов
    // в history.json могут лежать записи с уже удалёнными дискриминаторами kind
    // (например, legacy meeting_phase/pipeline_phase от выпиленных механик «Совещание»
    // и «Конвейер»). Полиморфная десериализация System.Text.Json на неизвестном kind
    // бросает исключение — при чтении всего массива разом пропала бы ВСЯ история чата.
    // Поэтому сначала парсим сырые элементы, затем каждый десериализуем отдельно:
    // неизвестные/битые записи тихо пропускаем, остальная история остаётся живой.
    private static List<StoredMessage> DeserializeMessages(List<JsonElement>? rawItems)
    {
        if (rawItems is null) return [];

        var messages = new List<StoredMessage>(rawItems.Count);
        foreach (var raw in rawItems)
        {
            try
            {
                if (raw.Deserialize<StoredMessage>(_opts) is { } message)
                    messages.Add(message);
            }
            // NotSupportedException — неизвестный дискриминатор kind (легаси-запись),
            // JsonException — запись не по схеме; в обоих случаях элемент пропускаем
            catch (Exception ex) when (ex is JsonException or NotSupportedException) { }
        }

        return messages;
    }

    // История читается с диска только когда живого аккумулятора нет (рестарт сервера,
    // холодное чтение) — значит, процессов и ватчеров тоже нет: незавершённый прогресс
    // workflow и фоновые агенты без bg_agent_done уже не завершатся. Помечаем,
    // иначе карточки крутили бы спиннер вечно.
    // Сюда же — нормализация легаси-карточек «Бюджет итерации израсходован»
    // (фича «Снять бюджетные лимиты», 12.12.2026): бюджет снят, вид BudgetExhausted
    // остался в enum только для чтения старых записей. Открытая такая карточка
    // закрывается как снятая при ЗАГРУЗКЕ — все пути доставки истории (LoadAsync
    // и LoadSync, из которых гидратируется и аккумулятор, и окно страницы
    // сегментного кэша — ChatHistorySegmentCache.ParseSegment) видят её уже
    // погашенной: проекция стадии не получает «решающую» карточку, волна доступна
    // при отсутствии иных препятствий. Stopped и чужие решения не трогаются.
    internal static void NormalizeColdCards(List<StoredMessage> messages)
    {
        foreach (var m in messages)
            switch (m)
            {
                case StoredWorkflowProgressMessage { IsDone: false } wp:
                    wp.IsDone = true;
                    wp.Aborted = true;
                    break;
                case StoredToolUseMessage { BgDone: null, Result: not null } tu
                    when IsBgLaunchAck(tu.Result):
                    tu.BgDone = true;
                    break;
#pragma warning disable CS0618 // легаси-вид читается намеренно — это и есть нормализация
                case StoredTeamEscalationMessage { Escalation: { Resolved: false } } esc
                    when esc.Escalation.Kind == Models.TeamEscalationKind.BudgetExhausted:
#pragma warning restore CS0618
                    esc.Escalation.Resolved = true;
                    esc.Escalation.ResolutionNote =
                        "Карточка бюджета закрыта автоматически: бюджет итерации снят (12.12.2026)";
                    break;
            }
    }

    // Чтение ленты ТОЛЬКО на просмотр (экран этапа, D1a): в отличие от LoadAsync не трогает файл —
    // LoadAsync на синтаксически битом history.json через JsonFileStore уносит его в .corrupt-бэкап, а
    // файл, который в этот момент дописывается, может быть виден обрезанным посередине записи. Здесь
    // записи разбираются по одной; недописанная хвостовая (и всё после неё) пропускается без исключения,
    // запись с неизвестным kind — тоже. Живой аккумулятор хода не учитывается: берётся то, что на диске.
    public IReadOnlyList<StoredMessage> ReadTolerant(string claudeSessionId)
    {
        if (!SessionIdGuard.IsSafe(claudeSessionId)) return [];
        var path = GetPath(claudeSessionId);
        byte[] bytes;
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var buffer = new MemoryStream();
            stream.CopyTo(buffer);
            bytes = buffer.ToArray();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return []; }

        var messages = new List<StoredMessage>();
        var reader = new Utf8JsonReader(bytes, isFinalBlock: true, state: default);
        try
        {
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartArray) return messages;
            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
            {
                // ParseValue бросает на недописанном значении — это и есть конец разбираемой части
                using var doc = JsonDocument.ParseValue(ref reader);
                try
                {
                    if (doc.RootElement.Deserialize<StoredMessage>(_opts) is { } message) messages.Add(message);
                }
                catch (Exception ex) when (ex is JsonException or NotSupportedException) { }
            }
        }
        catch (JsonException) { }
        return messages;
    }

    // Последний известный размер контекста чата из истории — серверный аналог фронтового
    // lastContextOf: обратный проход до последнего result с ContextTokens>0. Фолбэк оценки
    // контекста для ContextCapacityRegistry, когда живое значение (usage текущего хода,
    // ClaudeSession.LastContextTokens) недоступно: ход упал до первого assistant-сообщения,
    // сервер перезапущен, чат холодно открыт. null — значения в истории нет (новый чат либо
    // старая история до поля ContextTokens). ContextOverflow — редкий путь (ошибка).
    // Синхронный контракт держит Llm (оценка контекста — Func<int), поэтому здесь прямой
    // синхронный читатель, а не sync-over-async: с H3 LoadAsync настоящий async и блокировка
    // на нём была бы новой блокировкой потока. Асинхронные вызывающие берут
    // LastContextFromHistoryAsync (awaitable-цепочка, без блокировки).
    public int? LastContextFromHistory(string claudeSessionId)
    {
        if (string.IsNullOrWhiteSpace(claudeSessionId)) return null;
        return LastContextOf(LoadSync(claudeSessionId));
    }

    public async Task<int?> LastContextFromHistoryAsync(string claudeSessionId)
    {
        if (string.IsNullOrWhiteSpace(claudeSessionId)) return null;
        return LastContextOf(await LoadAsync(claudeSessionId));
    }

    private static int? LastContextOf(List<StoredMessage> messages)
    {
        for (var i = messages.Count - 1; i >= 0; i--)
            if (messages[i] is StoredResultMessage { ContextTokens: > 0 } r)
                return r.ContextTokens;
        return null;
    }

    // Синхронное чтение для синхронных контрактов: тот же разбор и та же нормализация
    // холодных карточек, что у LoadAsync, но без обёртки async в блок. internal — для
    // синхронных мест ядра (SessionHistory.GetOpenTeamEscalationsSync), не для новых
    // вызовов вне их: новый код предпочитает awaitable-цепочку.
    // virtual — общая точка подмены с LoadAsync (хвост H3, ревью ee5a5d2f №4): тестовые
    // фейки, задерживающие/гейтующие чтение, должны действовать и на синхронных путях.
    internal virtual List<StoredMessage> LoadSync(string claudeSessionId)
    {
        var messages = DeserializeMessages(JsonFileStore.Load<List<JsonElement>>(GetPath(claudeSessionId), _opts));
        NormalizeColdCards(messages);
        return messages;
    }

    // Реплики ЧЕЛОВЕКА для разбора чатов по темам: первые first и
    // последние last сообщения, которые владелец написал сам — без ответов ассистента, вывода
    // инструментов, вложений, директив цикла, авто-промптов задач и сообщений от агентов.
    // Без бэкфилла стоимостей и прочих побочек GetHistoryAsync: только чтение файла.
    // maxChars — грубая обрезка каждой реплики (окончательную делает сборщик промпта).
    public async Task<IReadOnlyList<string>> ReadHumanSnippetsAsync(string claudeSessionId,
        int first = 1, int last = 2, int maxChars = 400)
    {
        if (string.IsNullOrWhiteSpace(claudeSessionId)) return [];
        var human = (await LoadAsync(claudeSessionId))
            .OfType<StoredUserMessage>()
            .Where(IsHumanMessage)
            .Select(m => m.Text.Trim())
            .Where(t => t.Length > 0)
            .ToList();
        if (human.Count <= first + last)
            return human.Select(t => Cut(t, maxChars)).ToList();
        return human.Take(first).Concat(human.TakeLast(last)).Select(t => Cut(t, maxChars)).ToList();
    }

    // Сообщение написал сам человек, а не автоматика
    internal static bool IsHumanMessage(StoredUserMessage m) =>
        m.ViaAgent != true && m.SystemDirective != true && m.Auto != true
        && m.SenderPersonaId is null && m.StaffNote is null && m.DelegationTaskId is null;

    private static string Cut(string text, int max) => text.Length <= max ? text : text[..max];

    // tool_result фонового запуска — квитанция CLI, а не ответ (зеркало isAsyncLaunchAck
    // на фронте + маркеры workflow/resume)
    private static bool IsBgLaunchAck(string result) =>
        result.StartsWith("Async agent launched successfully", StringComparison.OrdinalIgnoreCase)
        || result.Contains("resumed from transcript in the background", StringComparison.Ordinal)
        || result.Contains("Transcript dir:", StringComparison.Ordinal);

    // Маркер обрыва хода рестартом сервера: дописывается при старте для сессий, бывших
    // Working/Waiting — иначе карточки инструментов без result крутят спиннер вечно,
    // а фронт не находит конца хода
    public async Task AppendTurnAbortedAsync(string claudeSessionId)
    {
        var messages = await LoadAsync(claudeSessionId);
        if (messages.Count == 0) return;
        // Ход реально оборван, только если после последнего сообщения пользователя
        // нет result/error/отметки «остановлен пользователем»
        for (var i = messages.Count - 1; i >= 0; i--)
        {
            if (messages[i] is StoredResultMessage or StoredErrorMessage or StoredInterruptedMessage) return;
            if (messages[i] is StoredUserMessage) break;
        }
        messages.Add(new StoredErrorMessage("Сервер был перезапущен во время хода — ход прерван")
        {
            Timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        });
        await SaveAsync(claudeSessionId, messages);
    }

    // Время последней записи файла истории чата (для инвалидации кешей, построенных над
    // историей — см. ProjectFileSessionsIndex). virtual — для тестов PrefixFingerprintCache: фейк управляет версией без реального файла.
    public virtual DateTime? LastWriteUtc(string claudeSessionId)
    {
        var path = GetPath(claudeSessionId);
        return File.Exists(path) ? File.GetLastWriteTimeUtc(path) : null;
    }

    // Ключевая запись источника (Save/Delete) обязана выбить ВСЕ производные кэши этой
    // истории: и монолитный снимок (ниже, прямым Invalidate), и состояние сегментного
    // read-cache (метку «текущее поколение снято» в ChatHistorySegmentCache). Сегментный
    // кэш регистрирует свою инвалидацию здесь хуком: направление связи одна — производный
    // кэш → сервис, поля с ссылкой на кэш у сервиса нет.
    private Action<string>? _onKeyInvalidated;
    internal void OnKeyInvalidated(Action<string> handler) => _onKeyInvalidated += handler;

    public virtual Task SaveAsync(string claudeSessionId, List<StoredMessage> messages)
    {
        JsonFileStore.Save(GetPath(claudeSessionId), messages, _opts);
        // Запись истории инвалидирует ключ read-only кэша явно: проверка версии до/после
        // ловит гонку чтения, но не запись, случившуюся после публикации снимка.
        _readCache.Invalidate(claudeSessionId);
        // Волна 3: выбить производные кэши (сегментный read-cache) хуком. Отказ хука не
        // должен глотать уведомление поиска: хук выполняется раньше, его исключение
        // откладывается и идёт наружу ПОСЛЕ уведомления (хвост W3: «уведомление поиска не
        // теряется при отказе инвалидации»).
        Exception? invalidationError = null;
        try { _onKeyInvalidated?.Invoke(claudeSessionId); }
        catch (Exception ex) { invalidationError = ex; }
        // Уведомление поиска — ПОСЛЕ успешной записи (И2: внеходовые пути идут тем же
        // SaveAsync; провал записи — не уведомление). Отказ наблюдателя не роняет запись:
        // I3 — поиск не участвует в успехе сохранения чата.
        if (_chatSearch is not null)
        {
            try { _chatSearch.OnHistorySaved(claudeSessionId); }
            catch (Exception) { /* sink — наблюдатель: его сбой не становится сбоем записи */ }
        }
        if (invalidationError is not null) throw invalidationError;
        return Task.CompletedTask;
    }

    // Удалить историю чата вместе с папкой сессии (при удалении чата). С папкой уходит и
    // производный history-cache (он под папкой сессии) — снесение файла без явной метки
    // оставило бы поколение «живым» в памяти процесса до следующей сборки.
    public void Delete(string claudeSessionId)
    {
        var dir = Path.Combine(_basePath, claudeSessionId);
        try
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
        catch (IOException) { /* файл занят — мусор дочистится при следующем удалении вручную */ }
        catch (UnauthorizedAccessException) { }
        _readCache.Invalidate(claudeSessionId);
        _onKeyInvalidated?.Invoke(claudeSessionId);
    }

    // Путь источника истории и корень папок сессий — часть контракта производного
    // ChatHistorySegmentCache (он кладёт history-cache рядом с history.json и не должен
    // дублировать layout). internal — для этой спины, не для новых вызовов вне её.
    internal string HistoryPath(string id) => GetPath(id);
    internal string SessionsBasePath => _basePath;

    // Общий LRU-бюджет чтения — тот же держатель, что у монолитных снимков: сегментный
    // read-cache публикует разобранные сегменты сюда же («общий бюджет 256 МиБ без
    // второго независимого потолка», разрез §5.2). internal — для этой же спины.
    internal ChatHistoryReadCache SharedReadCache => _readCache;

    private string GetPath(string id) => Path.Combine(_basePath, id, "history.json");

    // pending.json — очередь отложенных сообщений занятого чата рядом с history.json:
    // Delete выше сносит всю папку сессии, а значит и его. Пустая очередь — файла нет.
    private static readonly JsonSerializerOptions _pendingOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        Converters = { new System.Text.Json.Serialization.JsonStringEnumConverter() },
    };

    private string GetPendingPath(string id) => Path.Combine(_basePath, id, "pending.json");

    // Формат очереди живёт в ядре сессий (Services/Sessions/PendingQueue.cs): здесь только
    // чтение/запись файла, как с history.json.
    public Sessions.PendingQueueFile? LoadPending(string key) =>
        JsonFileStore.Load<Sessions.PendingQueueFile>(GetPendingPath(key), _pendingOpts);

    // items пуст — файл удаляется (нечего восстанавливать); иначе атомарная запись
    public void SavePending(string key, Sessions.PendingQueueFile state)
    {
        var path = GetPendingPath(key);
        if (state.Items.Count == 0)
        {
            try { if (File.Exists(path)) File.Delete(path); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            return;
        }
        JsonFileStore.Save(path, state, _pendingOpts);
    }
}
