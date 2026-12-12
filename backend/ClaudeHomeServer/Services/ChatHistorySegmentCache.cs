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
// Удаление старых поколений — отложенное и на чат: текущее и снятые поколения ведутся
// словарями по csid (очередь и «keep» на ключ чата) — сборка чата B не трогает очередь
// чата A. Публикация нового помечает предыдущее снятым, а сносит его следующая сборка.
// Читатель, начавший чтение со старого поколения, держит его файлы открытыми по handle —
// удаление их не вырывает из-под чтения; дочитывает старое целиком, пока наружу уже
// опубликовано новое. Закрепление — за поколением, бывшим указателем в момент НАЧАЛА
// чтения (свойство ниже, у TrimRetired/SweepOrphans): оно верно для чтений, начатых до
// следующей сборки; начатое после неё читает уже новое поколение. Сироты — каталоги вне
// текущего учёта (неопубликованные, от прежних версий формата, выпавшие после перезапуска) —
// сносятся при первой сборке ключа: TrimRetired их не касался вовсе, а поколение большого
// чата — десятки МиБ.
//
// Исключение сборки НЕ выходит из BuildAsync: это фоновая задача, её провал — null и
// тихий лог; вызывающий (и источник) не должны страдать от сбоя кэша.
// Класс public только потому, что его принимает публичный конструктор SessionHistory
// (CS0051, тот же случай, что у ролей S3): вовне он не назван ни одним типом —
// наружу остаются только internal-члены (тот же образец, что у SessionHistory).
public sealed class ChatHistorySegmentCache
{
    // Схема кэша: 1 — первая (эта). Нечитаемая/чужой версии манифест или указатель —
    // «кэша нет»: вызывающий читает источник. Смена формата = инкремент здесь, старые
    // поколения просто перестают читаться и сносятся следующей сборкой.
    internal const int SchemaVersion = 1;

    internal const string CacheDirName = "history-cache";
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
    // сборки) — на ключ чата: сборка чата B не тронет очередь чата A (вердикт финала W3:
    // глобальный учёт терял снятые поколения A при чужих сборках и сносил их под активным
    // читателем). Только метка: файлы существуют, пока их не снесла сборка, — активный
    // читатель их не теряет.
    private readonly Dictionary<string, string> _currentByCsid = [];
    // Снятые с указателя поколения в порядке публикации на ключ чата: последний элемент —
    // самый свежий. Очередь, не множество: «самый свежий снятый» — последний по публикации,
    // а не лексически наибольший (имена поколений не упорядочены — порядок держит очередь).
    private readonly Dictionary<string, List<string>> _retiredByCsid = [];
    // Ключи, чьё текущее поколение снято записью/удалением источника (метка до публикации
    // нового поколения на этой же сборке). «Текущий» путь чтения по метке не доверяет
    // диску: полный путь + пересборка. Явное чтение конкретного поколения (дочитывающий
    // читатель) меткой не снимается — его файлы не перезаписываются никогда.
    private readonly HashSet<string> _invalidatedKeys = [];
    // Для тестов: сколько задач сборки реально стартовало (в проде не читается)
    private long _buildTasksStarted;
    // Для тестов: сколько сегментов реально прочитано с диска и сколько разобраных сегментов
    // отдавал in-memory LRU (в проде не читается) — страница обязана читать сегменты
    // пересечения диапазона, а не весь файл.
    private long _segmentReads;
    private long _segmentCacheHits;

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
        // Ключевая запись/удаление источника (Save/Delete в ChatHistoryService) снимает
        // текущее поколение меткой до следующей сборки. Без этой метки доверие кэш
        // держал бы только на совпадении версии — а запись той же длины с возвратом mtime
        // версию не меняет (тот же известный случай, что у монолитного ключа H3):
        // страница отвечалась бы старым поколением при живом источнике.
        history.OnKeyInvalidated(InvalidateKey);
    }

    private void InvalidateKey(string csid)
    {
        if (!SessionIdGuard.IsSafe(csid)) return;
        lock (_gate) _invalidatedKeys.Add(csid);
    }

    private string CacheDirOf(string csid) =>
        Path.Combine(_history.SessionsBasePath, csid, CacheDirName);

    // ——— Сборка поколения (путь фоновой задачи) ———

    // Собрать поколение по текущему history.json. null — ничего не опубликовано: файл
    // ниже порога, его нет, версия источника изменилась во время чтения, провал записи.
    // Исключение наружу не выходит никогда — это фоновая задача.
    internal Task<string?> BuildAsync(string csid)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid)) return Task.FromResult<string?>(null);
            lock (_gate)
            {
                // Single-flight: уже строится — присоединяемся, второй задачи нет.
                // Завершённая задача из полёта вынута сразу (снял finally или она
                // завершилась синхронно и ещё не снята — сборка ниже порога, пустая
                // история): завершённая никогда не становится объектом ожидания —
                // следующий вызов после записи источника начнёт пересборку, а не
                // присоединится к завершённой навсегда.
                if (_inFlight.TryGetValue(csid, out var existing))
                {
                    if (!existing.IsCompleted) return existing;
                    _inFlight.Remove(csid);
                }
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

            // Уборка сирот при первой сборке ключа: снос на старте процесса их не касался
            // вовсе (единственный снос — TrimRetired по своей очереди), а поколение
            // большого чата — десятки МиБ. Выпавшие из учёта каталоги (не указатель, не
            // наша очередь) больше никем не читаются — сносим до своей сборки.
            var dir = CacheDirOf(csid);
            if (Directory.Exists(dir)) SweepOrphans(csid, dir);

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

            Directory.CreateDirectory(dir);
            var generation = await PublishGenerationAsync(csid, dir, manifest, segments);

            // Отложенное удаление: снести снятые поколения ДО объявления своего снимания —
            // иначе две соседние сборки выстроили бы очередь удалений, в которой своё
            // только что опубликованное поколение стало бы «снятым».
            TrimRetired(csid, dir);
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
    private async Task<string> PublishGenerationAsync(string csid, string dir, Manifest manifest, List<BuiltSegment> segments)
    {
        var generation = NextGenerationName();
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
            // Учёт на ключ чата: предыдущее поколение этого чата — в его очередь,
            // чужие чаты при этом не тронуты.
            if (_currentByCsid.TryGetValue(csid, out var previous))
                RetiredQueueOf(csid).Add(previous);
            _currentByCsid[csid] = generation;
            // Снятая метка снимается публикацией: новое поколение собрано из текущей
            // версии источника — с этой сборки снова читается кэш.
            _invalidatedKeys.Remove(csid);
        }
        return generation;
    }

    // Имя поколения — GUID: уникально в каталоге чата независимо от часов и перезапусков.
    // Счётка по секундам давала коллизию имён у разных чатов (имена совпадали) и требовала
    // обхода коллизий; порядок снятия держит очередь по ключу, а не имена — монотонность
    // имён нигде не сравнивается. Проходит SessionIdGuard (hex), как и имена чатов.
    private static string NextGenerationName() => Guid.NewGuid().ToString("N");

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

    // Снесение снятых поколений этого ключа — на один шаг позади самого свежего снятого:
    // тот ещё принадлежит активному читателю (его файлы не удаляются, пока он не дочитал —
    // на Windows занятой файл и вовсе не удалится, на Linux читатель держит handle).
    // Прочие снятые — старше любого возможного читателя (он закрепляется за поколением,
    // которое было указателем в момент начала чтения — верно для чтений, начатых до
    // следующей сборки): их сносим. Очередь по ключу —
    // по убыванию свежести: последний элемент — самый свежий снятый, его храним.
    private void TrimRetired(string csid, string dir)
    {
        string[] doomed;
        lock (_gate)
        {
            if (!_retiredByCsid.TryGetValue(csid, out var queue) || queue.Count <= 1) return;
            var keep = queue[^1]; // самый свежий снятый — под активным читателем
            doomed = [.. queue[..^1]];
            queue.Clear();
            queue.Add(keep);
        }
        foreach (var g in doomed) DeleteGenerationDir(dir, g);
    }

    // Очередь снятых поколений ключа (под _gate).
    private List<string> RetiredQueueOf(string csid) =>
        _retiredByCsid.TryGetValue(csid, out var queue) ? queue : (_retiredByCsid[csid] = []);

    // Уборка сирот при первой сборке ключа: каталоги поколений вне текущего учёта —
    // не указатель current.json, не очередь этого процесса. Это неопубликованные
    // (обрыв сборки: без манифеста или без указателя), каталоги прежнего формата
    // (имена по секундам) и выпавшие после перезапуска — живой читатель закрепляется
    // только за поколениями текущего учёта (указатель или самый свежий снятый; и то
    // верно для чтений, начатых до следующей сборки), их сносим до своей сборки:
    // для чата >20 МиБ сирота — десятки МиБ.
    // Тяжёлая часть — вне общего _gate: GetDirectories и чтение current.json — синхронный
    // диск, под локалом они стояли бы на каждом старте сборки и держали бы в очереди
    // сборки других чатов (single-flight-локал общий на процесс). Под локалом остаётся
    // только сверка с памятью процесса (учёт и чистка очереди) — наносекунды; список
    // onDisk — снимок на момент сверки: каталог, выросший сразу после него, снесёт
    // следующая сборка ключа, мусора это не копит.
    private void SweepOrphans(string csid, string dir)
    {
        var onDisk = new HashSet<string>();
        try
        {
            foreach (var name in Directory.GetDirectories(dir).Select(Path.GetFileName))
                if (!string.IsNullOrEmpty(name)) onDisk.Add(name!);
        }
        catch (IOException) { /* каталог снесён параллельным удалением чата — сирот нет */ }
        catch (UnauthorizedAccessException) { return; }

        var current = ReadCurrentPointerName(dir);

        List<string> orphans;
        lock (_gate)
        {
            var keep = new HashSet<string>();
            if (current is not null) keep.Add(current);
            if (_currentByCsid.TryGetValue(csid, out var own)) keep.Add(own);
            if (_retiredByCsid.TryGetValue(csid, out var queue)) keep.UnionWith(queue);
            orphans = [.. onDisk.Where(n => !keep.Contains(n))];

            // Выпавшее из очереди, чьего каталога уже нет на диске (снос внешним процессом
            // или прошлой версией кода), выпало и из очереди: иначе имя осталось бы в ней
            // навсегда, а его снос никогда бы не нашёл каталог.
            if (_retiredByCsid.TryGetValue(csid, out var stale))
            {
                stale.RemoveAll(n => !onDisk.Contains(n));
                if (stale.Count == 0) _retiredByCsid.Remove(csid);
            }
        }
        foreach (var g in orphans) DeleteGenerationDir(dir, g);
    }

    // Указатель на диске синхронно и только как имя: сироты — не содержимое кэша, а
    // имена каталогов; невалидированное имя указателя не сносит каталоги вслепую
    // (тот же отказ, что у ReadGenerationPointerAsync).
    private static string? ReadCurrentPointerName(string dir)
    {
        try
        {
            var bytes = File.ReadAllBytes(Path.Combine(dir, CurrentFileName));
            var generation = JsonSerializer.Deserialize<CurrentPointer>(bytes, SegmentOpts)?.Generation;
            return string.IsNullOrEmpty(generation) || !SessionIdGuard.IsSafe(generation) ? null : generation;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { return null; }
    }

    private static void DeleteGenerationDir(string dir, string generation)
    {
        try { Directory.Delete(Path.Combine(dir, generation), recursive: true); }
        catch (IOException) { /* занят читателем — попробуем при следующей сборке */ }
        catch (UnauthorizedAccessException) { }
    }

    // ——— Чтение опубликованного поколения ———

    // Указатель и манифест текущего поколения (без записей): для проверки актуальности
    // по версии и O(1)-выбора отпечатков курсора. null — кэша нет/он повреждён.
    internal async Task<GenerationInfo?> ReadCurrentAsync(string csid)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid)) return null;
            // Метка записи источника: текущее поколение снято, каким бы ни был его манифест
            // на диске. Вызывающий идёт полным путём; следующая сборка опубликует свежее.
            lock (_gate) { if (_invalidatedKeys.Contains(csid)) return null; }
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
    internal async Task<CachedGeneration?> ReadAllAsync(string csid)
    {
        var current = await ReadCurrentAsync(csid);
        return current is null ? null : await ReadAsync(csid, current.Generation);
    }

    // Чтение конкретного поколения — читатель закреплён за ним (тот, что был
    // указателем в момент начала): публикация нового посреди чтения его не пересекает,
    // читатель дочитывает своё — файлы поколения не перезаписываются никогда, а самый
    // свежий снятый не сносится до следующей-за-следующей сборки. null — нет/повреждён.
    internal async Task<CachedGeneration?> ReadAsync(string csid, string generation)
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

    // ——— Чтение окна страницы через сегменты (C2) ———

    // Новый REST-путь страницы: верни ChatHistoryTail.HistoryWindow — тот же оконный
    // контракт, что у полной ветки контроллеров (одна логика на обе ветки, паритет
    // ChatsHistoryTailTests/SessionsControllerTests). null — быстрого пути нет: файл ниже
    // порога (монолитный LRU — его территория), поколения нет или его версия не совпадает
    // с текущей версией источника (никакого частичного ответа из stale-кэша — вызывающий
    // идёт полным штатным путём; здесь же поднимается single-flight пересборка, и
    // следующий запрос читает кэш).
    // Чтение — только сегментов пересечения запрошенного диапазона: ленивый список
    // ниже отдаёт Compute ровно те индексы, которые попадают в возвращаемое окно
    // (полная выдача reset без limit — всё окно, и это тот полный ответ, который
    // просил клиент), а отпечатки префиксов берутся из манифеста O(1) — ради этого
    // они в нём и лежат (разрез §5.2).
    internal async Task<ChatHistoryTail.HistoryWindow?> ReadWindowAsync(
        string csid, int? after, string? fp, int? limit, int? before)
    {
        try
        {
            if (!SessionIdGuard.IsSafe(csid)) return null;
            var path = _history.HistoryPath(csid);
            var version = HistoryFileVersion.Of(path);
            // Файла нет или он ниже порога — сегментного пути нет (малые истории —
            // монолитный LRU, layout для них не создаётся)
            if (version is null || version.Length <= _minFileBytes) return null;

            var current = await ReadCurrentAsync(csid);
            if (current is null)
            {
                _ = BuildAsync(csid); // single-flight: присоединяемся к идущей или начинаем
                return null;
            }
            if (current.Manifest.HistoryFileVersion != version)
            {
                // Версия манифеста != версии источника: частичного ответа из старого кэша
                // нет — полный штатный путь вызывающего + пересборка на следующую чтение
                _ = BuildAsync(csid);
                return null;
            }

            // Курсор за пределами истории — не окно: отказ сюда, чтобы вызывающий отдал
            // прежний 400 (полная ветка проверяет before по длине истории). Без этого
            // Slice молча подменил бы несуществующий курсор хвостовой страницей (200).
            if (before is not null && !ChatHistoryPaginator.IsCursorValid(current.Manifest.Total, before.Value))
                return null;

            var reader = new SegmentPageReader(this, csid, CacheDirOf(csid), current);
            var window = ChatHistoryTail.Compute(reader, after, fp, limit, before,
                current.Manifest.PrefixFps);
            // Окно материализуется ДО возврата: ответ сериализует Messages вне этого метода,
            // и ленивый читатель читал бы сегменты во время сериализации. Снеси TrimRetired
            // поколение читателя между построением окна и выдачей ответа — IOException
            // возник бы в сериализаторе, вне catch ниже, и страница отдала бы 500
            // (полная ветка так не может: её список уже в памяти). Снос посреди этой
            // материализации ловится обычным отказом: null → вызывающий идёт полным путём.
            // В окно с limit ленивый читатель не входит — Slice и ResetWindow строят список
            // в Compute, здесь они не затронуты; полная выдача (reset без limit, в т.ч.
            // after>=0 с несшедшимся fp) стоит ровно полного чтения — того же, что этот
            // ответ стоил бы и так.
            return window.Messages is SegmentPageReader lazy
                ? window with { Messages = [.. lazy] }
                : window;
        }
        catch (Exception ex)
        {
            // Сбой чтения сегментов (битый/отсутствующий файл, неожиданный): кэш не
            // читается, источник не тронут — вызывающий идёт полным путём.
            LogError(ex, csid, "чтение окна через сегменты не удалось");
            return null;
        }
    }

    // Ленивый список записей поколения над ChatHistoryTail.Compute: Count — из манифеста,
    // запись разбирается только когда попадает в запрошенное окно (Compute трогает ровно
    // его индексы; обратный проход якоря в норме упирается в последний сегмент). Разобранные
    // сегменты кладутся в общий LRU (ChatHistoryReadCache, тот же бюджет, что у монолитных
    // снимков) — повторная страница того же диапазона их не перебирает. Файл сегмента
    // читается синхронно и поэлементно, как ReadTolerant: запросный поток не уходит в
    // sync-over-async, а цена — ровно сегменты пересечения, не весь файл.
    private sealed class SegmentPageReader : IReadOnlyList<StoredMessage>
    {
        private readonly ChatHistorySegmentCache _owner;
        private readonly string _csid;
        private readonly string _genDir;
        private readonly Manifest _manifest;
        private readonly Dictionary<int, IReadOnlyList<StoredMessage>> _segments = new();

        internal SegmentPageReader(ChatHistorySegmentCache owner, string csid, string cacheDir, GenerationInfo current)
        {
            _owner = owner;
            _csid = csid;
            _genDir = Path.Combine(cacheDir, current.Generation);
            _manifest = current.Manifest;
        }

        public int Count => _manifest.Total;

        // Полная enumeration — полный проход по всем сегментам: ChatHistoryTail.Compute
        // индексирует только окно, поэтому на боевом пути её нет; она есть как контракт
        // IReadOnlyList и стоит ровно цены полного чтения.
        public IEnumerator<StoredMessage> GetEnumerator()
        {
            for (var i = 0; i < _manifest.Total; i++) yield return this[i];
        }

        System.Collections.IEnumerator System.Collections.IEnumerable.GetEnumerator() => GetEnumerator();

        public StoredMessage this[int index]
        {
            get
            {
                if (index < 0 || index >= _manifest.Total)
                    throw new ArgumentOutOfRangeException(nameof(index));
                var si = SegmentIndexOf(index);
                if (!_segments.TryGetValue(si, out var segment))
                {
                    segment = ReadSegment(si);
                    _segments[si] = segment;
                }
                return segment[index - _manifest.Segments[si].Start];
            }
        }

        // Сегменты идут подряд без пропусков (IsValid манифеста) — нижний поиск по Start.
        private int SegmentIndexOf(int index)
        {
            var segments = _manifest.Segments;
            var lo = 0;
            var hi = segments.Length - 1;
            while (lo < hi)
            {
                var mid = (lo + hi + 1) / 2;
                if (segments[mid].Start <= index) lo = mid;
                else hi = mid - 1;
            }
            return lo;
        }

        private IReadOnlyList<StoredMessage> ReadSegment(int si)
        {
            var segment = _manifest.Segments[si];
            var cache = _owner._history.SharedReadCache;
            if (cache is not null &&
                cache.TryGetSegment(_csid, _manifest.HistoryFileVersion, segment.File, out var cached))
            {
                Interlocked.Increment(ref _owner._segmentCacheHits);
                return cached;
            }

            Interlocked.Increment(ref _owner._segmentReads);
            var bytes = ReadSegmentBytes(Path.Combine(_genDir, segment.File))
                ?? throw new IOException($"сегмент {segment.File} не читается");
            var parsed = ParseSegment(bytes);
            if (parsed is null || parsed.Count != segment.Count)
                throw new IOException($"сегмент {segment.File} не сходится с манифестом");
            return cache is null
                ? parsed
                : cache.PutSegment(_csid, _manifest.HistoryFileVersion, segment.File, parsed, segment.Bytes);
        }

        // Тот же открытый FileStream с FileShare.Delete, что у асинхронного ReadBytesAsync:
        // удаление поколения читателя из-под чтения не вырывает.
        private static byte[]? ReadSegmentBytes(string path)
        {
            try
            {
                using var fs = new FileStream(path, FileMode.Open, FileAccess.Read,
                    FileShare.ReadWrite | FileShare.Delete);
                using var ms = new MemoryStream();
                fs.CopyTo(ms);
                return ms.ToArray();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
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
    // Нормализация холодных карточек (доработка B1-2, вердикт 36eacca2 канд.3): поколения,
    // собранные ДО коммита нормализации, несут легаси-открытые карточки BudgetExhausted —
    // оконный путь обязан видеть их погашенными, как LoadAsync/LoadSync. Нормализация —
    // при разборе, ДО PutSegment: кэш получает погашенный снимок (та же семантика, что у
    // монолитного снимка — нормализованный список публикуется читателям). Идемпотентно:
    // сегменты свежих поколений уже записаны нормализованными.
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
        ChatHistoryService.NormalizeColdCards(messages);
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

    // Для тестов: физические чтения сегментов с диска и hits in-memory LRU разобраных
    // сегментов (в проде не читается) — «страница читает только сегменты пересечения
    // диапазона» меряется здесь
    internal long ObservedSegmentReads => Volatile.Read(ref _segmentReads);
    internal long ObservedSegmentCacheHits => Volatile.Read(ref _segmentCacheHits);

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
