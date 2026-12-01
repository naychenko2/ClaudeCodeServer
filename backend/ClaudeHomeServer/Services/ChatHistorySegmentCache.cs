using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Protocol;

namespace ClaudeHomeServer.Services;

// Производный read-cache больших историй (волна 3 «Быстродействие чатов», C1):
// history.json >20 МиБ целиком не держится в памяти — вместо этого под папкой сессии
// собирается поколение сегментов, и читатель дальше работает сегментами с ограниченным
// бюджетом (замер W3-0a: монолитный снимок 20 МиБ на четырёх тяжёлых файлах раздувает
// кучу до ~4,2 ГиБ; порог 80 МиБ держит снимок целиком — сегменты дают и скорость, и бюджет).
//
// Источник правды один — history.json. Кэш производный: восстанавливается пересборкой,
// в бэкап не едет (исключение каталога — BackupPaths), при любом сбое сборки или чтения
// источник остаётся нетронутым, а вызывающий читает его напрямую.
//
// Layout: data/sessions/{csid}/history-cache/{generation}/00000000.json… — сегменты
// (JSON-массивы записей, ~4 МиБ — стартовый ориентир, подтверждается замером),
// {generation}/manifest.json — описание поколения, history-cache/current.json — указатель
// последнего опубликованного поколения (атомарный, последний по публикации).
//
// Порядок публикации — crash-safe по построению: сначала все сегменты и манифест
// (каждый файл — tmp + fsync + rename), манифест — последним файлом поколения, и только
// потом current.json. Обрыв посреди сборки не оставит current указывающим на неполное
// поколение: без манифеста поколение неопубликовано и не читается.
//
// Версия источника снимается ДО и ПОСЛЕ чтения (HistoryFileVersion — mtime+длина, тот же
// признак, что у ChatHistoryReadCache): запись во время сборки — поколение не публикуется
// вовсе, следующая сборка соберёт свежую версию. Гонка «строится ↔ источник мутируется»
// закрыта именно этим, а не блокировкой: источник при любом исходе не тронут.
//
// Single-flight: одна задача сборки на файл. Конкурентные вызовы присоединяются к идущей
// (GetOrAdd под lock) и получают её результат; провалившаяся задача уходит из полёта,
// следующий вызов начнёт новую.
//
// Удаление старых поколений — отложенное: публикация нового только помечает предыдущее
// снятым, а сносит его следующая сборка. Читатель, начавший чтение со старого поколения,
// держит его файлы открытыми по handle — удаление их не вырывает из-под чтения;
// дочитывает старое целиком, пока наружу уже опубликовано новое.
//
// Исключение сборки НЕ выходит из BuildAsync: это фоновая задача, её провал — null и
// тихий лог; вызывающий (и источник) не должны страдать от сбоя кэша.
internal sealed class ChatHistorySegmentCache
{
    // Схема кэша: 1 — первая (эта). Нечитаемая/чужой версии манифест или указатель —
    // «кэша нет»: вызывающий читает источник. Смена формата = инкремент здесь, старые
    // поколения просто перестают читаться и сносятся следующей сборкой.
    internal const int SchemaVersion = 1;

    public const string CacheDirName = "history-cache";
    private const string CurrentFileName = "current.json";
    private const string ManifestFileName = "manifest.json";
    private const int SegmentIndexDigits = 8;

    // Записи сегмента сериализуются как HTTP-ответ истории (Web-дефолты + enum строками —
    // Program.cs AddJsonOptions) плюс relaxed-UTF-8 (как _opts ChatHistoryService): кэш
    // производный, побайтовая идентичность источнику не требуется, но кириллица в нём
    // стоит столько же, сколько в живом файле, а не в \uXXXX-раздуве (замер W3-0a).
    private static readonly JsonSerializerOptions SegmentOpts = new(JsonSerializerDefaults.Web)
    {
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
        Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private sealed record CurrentPointer([property: JsonPropertyName("generation")] string Generation);

    // Манифест поколения: версия источника, по которой собрано (её совпадение с текущей
    // версией файла — признак актуальности для вызывающего), размер истории и отпечатки
    // префиксов — те же значения, что считает ChatHistoryTail (тот же FpOptions-контракт),
    // поэтому курсор клиента сверяется с ними напрямую. По сегменту: файл, начальный
    // индекс, число записей, размер на диске — для чтения диапазона без всего поколения.
    // Имена полей фиксированы JsonPropertyName: формат на диске — контракт, он не должен
    // зависеть от опций сериализации.
    internal sealed record SegmentInfo(
        [property: JsonPropertyName("file")] string File,
        [property: JsonPropertyName("start")] int Start,
        [property: JsonPropertyName("count")] int Count,
        [property: JsonPropertyName("bytes")] long Bytes);

    internal sealed record Manifest(
        [property: JsonPropertyName("schema")] int Schema,
        [property: JsonPropertyName("historyFileVersion")] HistoryFileVersion HistoryFileVersion,
        [property: JsonPropertyName("total")] int Total,
        [property: JsonPropertyName("anchorIndex")] int AnchorIndex,
        [property: JsonPropertyName("anchorFp")] string? AnchorFp,
        [property: JsonPropertyName("prefixFps")] string[] PrefixFps,
        [property: JsonPropertyName("segments")] SegmentInfo[] Segments);

    // Снимок указателя для вызывающего: версия и отпечатки поколения — без самих записей.
    internal sealed record GenerationInfo(string Generation, Manifest Manifest);

    // Готовое поколение: манифест + записи. Messages — полный список (для больших файлов
    // это тот же пик памяти, что монолитное чтение; ограниченный бюджет даёт чтение по
    // диапазону сегментов — его подключают следующие шаги, здесь — полный путь).
    internal sealed record CachedGeneration(Manifest Manifest, IReadOnlyList<StoredMessage> Messages);

    private readonly ChatHistoryService _history;
    private readonly long _minFileBytes;
    private readonly int _segmentBytes;
    private readonly ILogger? _logger;

    // Single-flight: csid → идущая задача сборки. Lock короткий — под ним только выбор
    // задачи и её запуск; чтение файла и запись сегментов идут вне lock.
    private readonly object _gate = new();
    private readonly Dictionary<string, Task<string?>> _inFlight = new();
    // Текущее опубликованное поколение и снятые с указателя (ждут удаления следующей
    // сборкой). Только метка: файлы существуют, пока их не снесла сборка, — активный
    // читатель их не теряет.
    private string? _current;
    // Снятые с указателя поколения в порядке публикации: последний элемент — самый
    // свежий. Очередь, не множество: «самый свежий снятый» — последний по публикации,
    // а не лексически наибольший (при коллизии имён за одну секунду порядок не потеряется).
    private readonly List<string> _retired = [];
    // Для тестов: сколько задач сборки реально стартовало (в проде не читается)
    private long _buildTasksStarted;

    // Порог и размер сегмента — из решения владельца (01.12): монолитный предел 20 МиБ
    // остаётся, больше него — сегменты; ~4 МиБ — стартовый ориентир, подтверждается замером.
    // Параметры — в байтах: тесты проверяют разбиение на малых числах, прод-passing
    // конфиг (History:SegmentCache*) переводится в байты на месте вызова.
    internal const long DefaultMinFileBytes = 20L * 1024 * 1024;
    internal const int DefaultSegmentBytes = 4 * 1024 * 1024;

    internal ChatHistorySegmentCache(
        ChatHistoryService history, ILogger? logger = null,
        long minFileBytes = DefaultMinFileBytes, int segmentBytes = DefaultSegmentBytes)
    {
        _history = history;
        _logger = logger;
        _minFileBytes = minFileBytes;
        _segmentBytes = segmentBytes;
    }

    private string CacheDirOf(string csid) =>
        Path.Combine(_history.SessionsBasePath, csid, CacheDirName);

    // ——— Сборка поколения (путь фоновой задачи) ———

    // Собрать поколение по текущему history.json. null — ничего не опубликовано: файл
    // ниже порога, его нет, версия источника изменилась во время чтения, провал записи.
    // Исключение наружу не выходит никогда — это фоновая задача.
    public Task<string?> BuildAsync(string csid)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid)) return Task.FromResult<string?>(null);
            lock (_gate)
            {
                // Single-flight: уже строится — присоединяемся, второй задачи нет
                if (_inFlight.TryGetValue(csid, out var existing)) return existing;
                var task = BuildOneAsync(csid);
                _inFlight[csid] = task;
                return task;
            }
        }
        catch (Exception ex)
        {
            LogError(ex, csid, "сборка поколения не началась");
            return Task.FromResult<string?>(null);
        }
    }

    private async Task<string?> BuildOneAsync(string csid)
    {
        Interlocked.Increment(ref _buildTasksStarted);
        try
        {
            var path = _history.HistoryPath(csid);
            var versionBefore = HistoryFileVersion.Of(path);
            if (versionBefore is null || versionBefore.Length <= _minFileBytes) return null;

            var messages = await _history.LoadAsync(csid);
            if (messages.Count == 0) return null;

            // Версия после чтения: файл дописывали, пока мы его читали, — снимок мог быть
            // снят с середины записи. Ничего не публикуем: источник не тронут, следующая
            // сборка возьмёт свежую версию.
            if (HistoryFileVersion.Of(path) != versionBefore) return null;

            var prefixFps = ChatHistoryTail.AllPrefixFingerprints(messages);
            var anchorIndex = ChatHistoryTail.AnchorIndex(messages);
            var anchorFp = anchorIndex >= 0 ? prefixFps[anchorIndex] : null;

            var segments = BuildSegments(messages);
            var manifest = new Manifest(
                SchemaVersion, versionBefore, messages.Count, anchorIndex, anchorFp, prefixFps,
                [.. segments.Select((s, i) => new SegmentInfo(SegmentFileName(i), s.Start, s.Count, s.Bytes.LongLength))]);

            var dir = CacheDirOf(csid);
            Directory.CreateDirectory(dir);
            var generation = await PublishGenerationAsync(dir, manifest, segments);

            // Отложенное удаление: снести снятые поколения ДО объявления своего снимания —
            // иначе две соседние сборки выстроили бы очередь удалений, в которой своё
            // только что опубликованное поколение стало бы «снятым».
            TrimRetired(dir);
            return generation;
        }
        catch (Exception ex)
        {
            // Любой провал (IO, диск, неожиданный): источник не тронут, кэш не опубликован.
            LogError(ex, csid, "сборка поколения не удалась");
            return null;
        }
        finally
        {
            lock (_gate) _inFlight.Remove(csid);
        }
    }

    private sealed record BuiltSegment(byte[] Bytes, int Start, int Count);

    // Разбивка по байтам сериализованных записей: запись не режется никогда, сегмент
    // закрывается, когда следующий не влезает в ~4 МиБ. Пустых сегментов нет; сериализация
    // одной записи — ровно один раз (пересчёт удвоил бы цену сборки большого файла).
    private List<BuiltSegment> BuildSegments(List<StoredMessage> messages)
    {
        var serialized = new byte[messages.Count][];
        for (var i = 0; i < messages.Count; i++)
            serialized[i] = JsonSerializer.SerializeToUtf8Bytes(messages[i], SegmentOpts);

        var segments = new List<BuiltSegment>();
        var current = new List<byte[]>();
        var currentBytes = 2; // скобки «[]»
        var start = 0;
        for (var i = 0; i < messages.Count; i++)
        {
            var itemBytes = serialized[i].Length + (current.Count > 0 ? 1 : 0); // запятая
            if (current.Count > 0 && currentBytes + itemBytes > _segmentBytes)
            {
                segments.Add(CloseSegment(current, start));
                current = [];
                currentBytes = 2;
                start = i;
            }
            current.Add(serialized[i]);
            currentBytes += itemBytes;
        }
        if (current.Count > 0) segments.Add(CloseSegment(current, start));
        return segments;
    }

    private static BuiltSegment CloseSegment(List<byte[]> items, int start)
    {
        var json = "[" + string.Join(",", items.Select(b => System.Text.Encoding.UTF8.GetString(b))) + "]";
        var bytes = System.Text.Encoding.UTF8.GetBytes(json);
        return new BuiltSegment(bytes, start, items.Count);
    }

    // Публикация: сегменты (tmp+fsync+rename), затем манифест (последний файл поколения),
    // затем current.json (атомарно). Возвращает имя опубликованного поколения.
    private async Task<string> PublishGenerationAsync(string dir, Manifest manifest, List<BuiltSegment> segments)
    {
        var generation = NextGenerationName(dir);
        var genDir = Path.Combine(dir, generation);
        Directory.CreateDirectory(genDir);
        for (var i = 0; i < segments.Count; i++)
            await WriteAtomicAsync(Path.Combine(genDir, SegmentFileName(i)), segments[i].Bytes);
        await WriteAtomicAsync(Path.Combine(genDir, ManifestFileName),
            JsonSerializer.SerializeToUtf8Bytes(manifest, SegmentOpts));

        // Указатель — последним: до его публикации поколение неопубликовано ни для кого.
        await WriteAtomicAsync(Path.Combine(dir, CurrentFileName),
            JsonSerializer.SerializeToUtf8Bytes(new CurrentPointer(generation), SegmentOpts));

        lock (_gate)
        {
            var previous = _current;
            _current = generation;
            if (previous is not null) _retired.Add(previous);
        }
        return generation;
    }

    // Имя поколения — monotonic по времени UTC (счётка yyyyMMddHHmmss): новое поколение
    // лексически позже любого прежнего — «снять с указателя» сравнивается порядком.
    // Коллизия за ту же секунду — счётчиком: соседние сборки не столкнулись бы именами.
    private static string NextGenerationName(string dir)
    {
        var stem = DateTime.UtcNow.ToString("yyyyMMddHHmmss");
        var candidate = stem;
        for (var i = 2; Directory.Exists(Path.Combine(dir, candidate)); i++)
            candidate = $"{stem}-{i}";
        return candidate;
    }

    private static string SegmentFileName(int index) => index.ToString($"D{SegmentIndexDigits}") + ".json";

    // Запись атомарна по схеме JsonFileStore: tmp → fsync → rename с заменой. Крэш посреди
    // записи не портит целевой файл; .tmp в бэкап не едет по общему правилу BackupPaths.
    private static async Task WriteAtomicAsync(string path, byte[] bytes)
    {
        var tmp = path + ".tmp";
        await using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(bytes);
            fs.Flush(flushToDisk: true);
        }
        if (File.Exists(path)) File.Delete(path);
        File.Move(tmp, path);
    }

    // Снесение снятых поколений — на один шаг позади самого свежего снятого: тот ещё
    // принадлежит активному читателю (его файлы не удаляются, пока он не дочитал — на
    // Windows занятой файл и вовсе не удалится, на Linux читатель держит handle).
    // Прочие снятые — старше любого возможного читателя (он закрепляется за поколением,
    // которое было указателем в момент начала чтения): их сносим. Очередь _retired —
    // по убыванию свежести: последний элемент — самый свежий снятый, его храним.
    private void TrimRetired(string dir)
    {
        string[] doomed;
        lock (_gate)
        {
            if (_retired.Count <= 1) return;
            var keep = _retired[^1]; // самый свежий снятый — под активным читателем
            doomed = [.. _retired[..^1]];
            _retired.Clear();
            _retired.Add(keep);
        }
        foreach (var g in doomed)
        {
            try { Directory.Delete(Path.Combine(dir, g), recursive: true); }
            catch (IOException) { /* занят читателем — попробуем при следующей сборке */ }
            catch (UnauthorizedAccessException) { }
        }
    }

    // ——— Чтение опубликованного поколения ———

    // Указатель и манифест текущего поколения (без записей): для проверки актуальности
    // по версии и O(1)-выбора отпечатков курсора. null — кэша нет/он повреждён.
    public async Task<GenerationInfo?> ReadCurrentAsync(string csid)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid)) return null;
            var dir = CacheDirOf(csid);
            var generation = await ReadGenerationPointerAsync(dir);
            if (generation is null) return null;
            var manifest = await ReadManifestAsync(Path.Combine(dir, generation));
            return manifest is null ? null : new GenerationInfo(generation, manifest);
        }
        catch (Exception ex)
        {
            LogError(ex, csid, "чтение указателя поколения не удалось");
            return null;
        }
    }

    // Полное чтение текущего поколения: записи всех сегментов, собранные по порядку
    // манифеста. null — кэша нет/он повреждён (битый указатель/манифест/сегмент) —
    // вызывающий читает источник.
    public async Task<CachedGeneration?> ReadAllAsync(string csid)
    {
        var current = await ReadCurrentAsync(csid);
        return current is null ? null : await ReadAsync(csid, current.Generation);
    }

    // Чтение конкретного поколения — читатель закреплён за ним (тот, что был
    // указателем в момент начала): публикация нового посреди чтения его не пересекает,
    // читатель дочитывает своё — файлы поколения не перезаписываются никогда, а самый
    // свежий снятый не сносится до следующей-за-следующей сборки. null — нет/повреждён.
    public async Task<CachedGeneration?> ReadAsync(string csid, string generation)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid) || !SessionIdGuard.IsSafe(generation)) return null;
            var genDir = Path.Combine(CacheDirOf(csid), generation);
            var manifest = await ReadManifestAsync(genDir);
            if (manifest is null) return null;
            var messages = await ReadSegmentsAsync(genDir, manifest);
            return messages is null ? null : new CachedGeneration(manifest, messages);
        }
        catch (Exception ex)
        {
            LogError(ex, csid, "чтение поколения не удалось");
            return null;
        }
    }

    private static async Task<string?> ReadGenerationPointerAsync(string dir)
    {
        var pointer = await ReadJsonAsync<CurrentPointer>(Path.Combine(dir, CurrentFileName));
        var generation = pointer?.Generation;
        // Имя из указателя — только валидированный сегмент пути: чужой/битый current.json
        // не должен выносить чтение за пределы history-cache (path traversal).
        if (string.IsNullOrEmpty(generation) || !SessionIdGuard.IsSafe(generation)) return null;
        return generation;
    }

    private static async Task<Manifest?> ReadManifestAsync(string genDir)
    {
        var manifest = await ReadJsonAsync<Manifest>(Path.Combine(genDir, ManifestFileName));
        return IsValid(manifest) ? manifest : null;
    }

    // Манифест годен только если он самособой: схема, длина префиксов = total, сегменты
    // идут подряд без пропусков и наложений. Расхождение — кэш не читается (источник — да).
    private static bool IsValid(Manifest? m)
    {
        if (m is null || m.Schema != SchemaVersion || m.HistoryFileVersion is null) return false;
        if (m.PrefixFps is null || m.Segments is null || m.Total < 0) return false;
        if (m.Total != m.PrefixFps.Length) return false;
        if (m.AnchorIndex < -1 || m.AnchorIndex >= m.Total) return false;
        if (m.AnchorIndex >= 0 && string.IsNullOrEmpty(m.AnchorFp)) return false;
        if (m.Total == 0) return m.Segments.Length == 0;
        if (m.Segments.Length == 0) return false;
        var start = 0;
        foreach (var s in m.Segments)
        {
            if (string.IsNullOrEmpty(s.File) || s.Start != start || s.Count <= 0) return false;
            start += s.Count;
        }
        return start == m.Total;
    }

    private static async Task<IReadOnlyList<StoredMessage>?> ReadSegmentsAsync(string genDir, Manifest manifest)
    {
        var messages = new List<StoredMessage>(manifest.Total);
        foreach (var segment in manifest.Segments)
        {
            var bytes = await ReadBytesAsync(Path.Combine(genDir, segment.File));
            if (bytes is null) return null; // сегмента нет или он не читается — кэш не годится
            var parsed = ParseSegment(bytes);
            if (parsed is null || parsed.Count != segment.Count) return null;
            messages.AddRange(parsed);
        }
        return messages;
    }

    // Разбор сегмента поэлементно, как в истории: одна битая запись не должна стоить всего
    // чтения; но число записей обязано сойтись с манифестом (иначе индексная модель курсора
    // разъедется — такой кэш не читается).
    private static List<StoredMessage>? ParseSegment(byte[] bytes)
    {
        var messages = new List<StoredMessage>();
        var reader = new Utf8JsonReader(bytes, isFinalBlock: true, state: default);
        try
        {
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartArray) return null;
            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
            {
                using var doc = JsonDocument.ParseValue(ref reader);
                try
                {
                    if (doc.RootElement.Deserialize<StoredMessage>(SegmentOpts) is { } message) messages.Add(message);
                }
                catch (Exception ex) when (ex is JsonException or NotSupportedException) { }
            }
        }
        catch (JsonException) { return null; }
        return messages;
    }

    private static async Task<T?> ReadJsonAsync<T>(string path)
    {
        var bytes = await ReadBytesAsync(path);
        if (bytes is null) return default;
        try { return JsonSerializer.Deserialize<T>(bytes, SegmentOpts); }
        catch (JsonException) { return default; }
    }

    // Открытый FileStream с FileShare.Delete: читатель держит файл по handle — его
    // удаление (TrimRetired) не вырывает чтение из-под ног.
    private static async Task<byte[]?> ReadBytesAsync(string path)
    {
        try
        {
            await using var fs = new FileStream(path, FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete);
            using var ms = new MemoryStream();
            await fs.CopyToAsync(ms);
            return ms.ToArray();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    // Для тестов: сколько задач сборки стартовало (в проде не читается)
    internal long ObservedBuildTasks => Volatile.Read(ref _buildTasksStarted);

    // Для тестов: поколения на диске (в проде не читается) — проверка «ничего не
    // опубликовано» и «старое поколение не снесено раньше времени».
    internal string[] ObservedGenerations(string csid)
    {
        try
        {
            var dir = CacheDirOf(csid);
            if (!Directory.Exists(dir)) return [];
            return [.. Directory.GetDirectories(dir).Select(Path.GetFileName).Where(n => !string.IsNullOrEmpty(n)).Select(n => n!)];
        }
        catch (IOException) { return []; }
    }

    private void LogError(Exception ex, string csid, string what) =>
        _logger?.LogError(ex, "history-segment-cache {CsId}: {What}", csid, what);
}
