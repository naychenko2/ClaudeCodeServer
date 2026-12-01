using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;

namespace ClaudeHomeServer.Services.Tasks;

// Состояние persisted-операции старта фичи (разрез «Персоны заводят фичи сами» §3):
// чат → эпик → доставка инициатора. Accepted — финальное «инициатор отвечен»;
// промежуточные — на границах саги B2.
public enum FeatureStartState
{
    ChatPending,
    EpicPending,
    DispatchPending,
    Accepted,
}

// Вид брифа: текст вызова или снимок заметки. В ключ повтора входит СОДЕРЖИМОЕ, а не ссылка:
// изменённая заметка — новый бриф валиден, прежняя сага остаётся со своим снимком (разрез §3).
public sealed class FeatureStartBrief
{
    public string Kind { get; set; } = "text";
    public string Text { get; set; } = "";
    public string? NoteId { get; set; }
    // Снимок заметки-брифа (kind=note): заголовок/источник/обновлено — для инициатора и эпика
    public string? NoteTitle { get; set; }
    public string? NoteSource { get; set; }
    public string? NoteUpdatedAt { get; set; }
}

// Снимок вызова до регистрации эпика (разрез §3): живёт в записи до создания эпика,
// после — снимок уже в Description эпика, и операция его может забыть (решение B2).
public sealed class FeatureStartSnapshot
{
    public string Title { get; set; } = "";
    public FeatureStartBrief Brief { get; set; } = new();
    // Пожелание маршрута: данные для эпика, НЕ решение маршрута (разрез §1)
    public string PreferredRoute { get; set; } = "";
}

// Запись persisted-операции. Ключ повтора — SHA-256 от length-prefixed снимка;
// caller/persona хранятся в записи, но в ключ не входят: другой разрешённый помощник
// с тем же брифом получает ту же фичу (разрез §3 «Ключ повтора»).
public sealed class FeatureStartRecord
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public string Key { get; set; } = "";
    // Арендатор — ключ записи и часть ключа повтора
    public string TenantOwnerId { get; set; } = "";
    // Человек-актор хода-вызова (GetTurnActor), не персона
    public string ActorId { get; set; } = "";
    // Caller-контекст — вне ключа повтора (сознательно, разрез §3)
    public string CallerSessionId { get; set; } = "";
    public string? CallerPersonaId { get; set; }
    public string ProjectId { get; set; } = "";
    // Арендатор целевого проекта (= TenantOwnerId сегодня; отдельным полем — чтобы B2-сверка
    // «чат принимается только при совпадении проекта/владельца» шла по полям записи, не догадке)
    public string ProjectTenantId { get; set; } = "";
    public FeatureStartSnapshot Snapshot { get; set; } = new();
    // Зарезервированные GUID: резервация до материализации закрывает рестарт на любой
    // границе саги (разрез §3): тот же GUID пересоздаётся, дублей нет.
    public string ReservedChatId { get; set; } = Guid.NewGuid().ToString();
    // Резервация GUID эпика: формат id задач — белый список ^[A-Za-z0-9_-]{1,128};
    // Guid "N" — 32 hex-символа, формат проходит.
    public string ReservedEpicId { get; set; } = Guid.NewGuid().ToString("N");
    public FeatureStartState State { get; set; } = FeatureStartState.ChatPending;
    // Продолжение после записи маршрута (B3): поле аддитивное — записи до него (нет в JSON)
    // читаются None: старые операции не получают второй побудки при старте кода.
    public FeatureStartRouteContinuation RouteContinuation { get; set; } = FeatureStartRouteContinuation.None;
    // Краткая причина текущего состояния продолжения (для pending — почему ещё не доставлено:
    // held/queue_full/сбой; для sent — чем закрыта: skipped/conflict/marker). Служебная, наружу не едет.
    public string? RouteContinuationReason { get; set; }
    // Рассылка task_changed(created) и EpicWorkflowRecommend.Start для эпика сделаны. Факт
    // держит ЗАПИСЬ, а не существование эпика: иначе краш между Create и рассылкой при
    // живом эпике оставлял бы эпик без события доски и маршрута навсегда (мажор R-B2).
    // Записи до этого поля (нет в JSON) читаются false — граница EpicPending у них
    // досылает, состояния DispatchPending/Accepted гарантируют прошедшую рассылку.
    public bool EpicAnnounced { get; set; }
    // Фактическая доставка инициатора: null — доставка ещё не решалась (граница B2)
    public FeatureStartDelivery? Delivery { get; set; }
    public string? LastError { get; set; }
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

// Фактическая доставка инициатора: факт приёма, а не намерение (разрез §3 «Не помечаем
// инициатор "доставленным" заранее»). B2 ищет маркер в истории/очередях и заполняет.
public sealed class FeatureStartDelivery
{
    public bool? InitializerSent { get; set; }
    public string? AcceptedAt { get; set; }
    public string? Outcome { get; set; } // running | queued | device_waiting | completed
}

// Продолжение accepted-операции после записи маршрута (B3): none — не требовалось (старая
// запись или сигнал не дошёл); pending — требуется, ещё не доставлено (повторит событие,
// resume или startup recovery); sent — закрыта: доставлена или терминально снята
// (cut уже запущен, конфликт удалённых сущностей). Причина перехода — RouteContinuationReason.
public enum FeatureStartRouteContinuation
{
    None,
    Pending,
    Sent,
}

// {version, starts: [...]}
public sealed class FeatureStartFile
{
    public int Version { get; set; } = FeatureStartStore.FormatVersion;
    // Записей немного (старт фичи — редкое действие), файл остаётся маленьким.
    public List<FeatureStartRecord> Starts { get; set; } = [];
}

// Стор стартов фич: data/feature-starts.json (разрез §3). Файл в data/ — в бэкап по умолчанию
// (BackupPaths работает от обратного), BackupSchema.Version не растёт. Все методы чтения отдают
// КОПИИ; запись = мутация снимка + атомарный JsonFileStore.Save под общим замком файла.
// Битый файл JsonFileStore уносит в .corrupt-*.bak и стор стартует пустым (там же, как
// WorkflowTemplateStore).
public sealed class FeatureStartStore
{
    public const int FormatVersion = 1;
    // Лимит снимка брифа: выше контракта (1–50000) валидирует тулсет ДО записи; стор ставит
    // жёсткий потолок записи (защита от правки файла руками, а не контракт).
    internal const int SnapshotLimit = 50000;
    internal const int TitleLimit = 200;

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
        Converters = { new JsonStringEnumConverter(JsonNamingPolicy.CamelCase) },
    };

    private readonly string _path;
    private readonly ILogger<FeatureStartStore>? _log;
    // Общий замок файла: мутация+сохранение снимка сериализованы — межключевые гонки
    // не теряют чужих записей.
    private readonly object _fileLock = new();
    // Per-key замки: решение «создавать ли» принимается под замком СВОЕГО ключа.
    // Снятие per-key замка (мутация c2) двое из 16 параллельных потоков одновременно
    // видят пусто и создают дубль — тест ConcurrentGetOrCreate краснеет.
    private readonly ConcurrentDictionary<string, object> _keyLocks = new(StringComparer.Ordinal);
    private List<FeatureStartRecord> _records = [];

    public FeatureStartStore(IConfiguration config, ILogger<FeatureStartStore>? log = null)
        : this(ResolvePath(config), log) { }

    // Прямой конструктор для тестов: произвольный путь файла.
    public FeatureStartStore(string path, ILogger<FeatureStartStore>? log = null)
        : this(path, log, load: true) { }

    private FeatureStartStore(string path, ILogger<FeatureStartStore>? log, bool load)
    {
        _path = path;
        _log = log;
        if (!load) return;
        var loaded = JsonFileStore.Load<FeatureStartFile>(_path, JsonOpts, _log);
        if (loaded is null)
        {
            _records = [];
            return;
        }
        if (loaded.Version > FormatVersion)
        {
            // Файл записан более новым кодом: не перезаписываем чужой формат, стартуем пустым.
            _log?.LogWarning("{Path}: формат v{V} новее кода (v{Code}) — файл игнорируется, запись отключена",
                _path, loaded.Version, FormatVersion);
            _records = [];
            return;
        }
        var records = Sanitize(loaded);
        // Записи до снимка содержимого (эпоха B1): для note-брифа ключ выводился из id заметки,
        // текст снимка оставал пустым — после перехода на ключ по содержимому (B2) такую запись
        // не найдёт ни один повтор, она осиротела (хвост ревью R-B1 №3). Снимок B2-эпоры всегда
        // несёт заголовок заметки — по нему эпоха и различается. Чистка однократная при загрузке,
        // с сохранением: файл не должен возить мусор на каждом старте.
        var orphans = records.Count(IsOrphanedPreContentSnapshot);
        if (orphans > 0)
        {
            _records = records.Where(r => !IsOrphanedPreContentSnapshot(r)).ToList();
            _log?.LogWarning("{Path}: {N} записей до снимка содержимого (остатки B1) — удалены", _path, orphans);
            Save();
        }
        else
        {
            _records = records;
        }
    }

    private static bool IsOrphanedPreContentSnapshot(FeatureStartRecord r) =>
        r.Snapshot.Brief.Kind == "note" && string.IsNullOrEmpty(r.Snapshot.Brief.NoteTitle);

    private static string ResolvePath(IConfiguration config)
    {
        var dataPath = config["DataPath"] ?? Path.Combine(AppContext.BaseDirectory, "data", "projects.json");
        return Path.Combine(Path.GetDirectoryName(dataPath)!, "feature-starts.json");
    }

    // Вычисление ключа повтора (разрез §3): SHA-256 от length-prefixed полей — склейка
    // («ab»,«c» vs «a»,«bc») невозможна, длина каждого сегмента едет перед значением.
    // caller/persona в сигнатуре НЕТ (compile-time гарантия «вне ключа»).
    public static string ComputeKey(
        string tenantOwnerId, string projectId, string title,
        string briefKind, string briefText, string? noteId, string preferredRoute)
    {
        var sb = new StringBuilder();
        void Seg(string s) => sb.Append(s.Length).Append(':').Append(s).Append('|');
        Seg(tenantOwnerId);
        Seg(projectId);
        Seg(title.Trim());
        Seg(briefKind);
        Seg(NormalizeText(briefText));
        Seg(noteId ?? "");
        Seg(NormalizeText(preferredRoute));
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(sb.ToString()));
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    // Нормализация в ключе: CRLF→LF и Trim только краёв (разрез §3): «прошлый бриф» и
    // повтор с переводом строк Windows/Unix — один и тот же бриф.
    private static string NormalizeText(string s) => s.Replace("\r\n", "\n").Trim();

    // Единая точка мутации: под per-key замком решения; добавление+сохранение под замком файла.
    // «Перечитывание под замком» — поиск по актуальному in-memory снимку: мутации идут
    // под _fileLock, снимок актуален всегда; с диска стор не перечитывает (файл пишет
    // только этот процесс).
    public (FeatureStartRecord Record, bool Created) GetOrCreate(
        string key, string tenantOwnerId, Func<FeatureStartRecord> create)
    {
        var keyLock = _keyLocks.GetOrAdd(key, static _ => new object());
        lock (keyLock)
        {
            lock (_fileLock)
            {
                var found = _records.Find(r => r.Key == key && r.TenantOwnerId == tenantOwnerId);
                if (found is not null) return (found, false);
            }
            var record = create();
            lock (_fileLock)
            {
                _records.Add(record);
                Save();
            }
            return (record, true);
        }
    }

    // Мутация существующей записи (B2 двигает State/Delivery/LastError): сохранение под
    // общим замком файла, атомарное. Не найдена — InvalidOperationException (fail-closed).
    public void Update(FeatureStartRecord record)
    {
        lock (_fileLock)
        {
            // record обязан быть объектом ЭТОГО стора (вернул GetOrCreate): мутация копии
            // бесследно пропала бы — fail-closed.
            if (!_records.Contains(record))
                throw new InvalidOperationException("Запись не принадлежит этому стору (мутация копии запрещена)");
            record.UpdatedAt = DateTime.UtcNow;
            Save();
        }
    }

    // Мутация по ключу без исключения (B2, хвост ревью R-B1): чтение отдаёт КОПИИ, поэтому
    // сага мутирует по ключу под общим замком файла; запись не найдена — no-op (отказ саги
    // идёт в LastError/ответ, не исключением).
    public void UpdateByKey(string key, string tenantOwnerId, Action<FeatureStartRecord> mutate)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.Key == key && r.TenantOwnerId == tenantOwnerId);
            if (found is null) return;
            mutate(found);
            found.UpdatedAt = DateTime.UtcNow;
            Save();
        }
    }

    // Чтение копий (живой объект наружу не уходит): для B2 (маркер, сверка чата) и тестов.
    public FeatureStartRecord? Find(string key, string tenantOwnerId)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.Key == key && r.TenantOwnerId == tenantOwnerId);
            return found is null ? null : Clone(found);
        }
    }

    // Все записи арендатора (копии): подсчёт операций и B2-поиски по чату/эпику.
    public IReadOnlyList<FeatureStartRecord> All(string tenantOwnerId)
    {
        lock (_fileLock)
            return _records.Where(r => r.TenantOwnerId == tenantOwnerId).Select(Clone).ToList();
    }

    // Копия по зарезервированному id эпика (B3): продолжение ищется по эпику, который принёс
    // сигнал «маршрут записан», — ключ повтора брифа сигналом не переносится.
    public FeatureStartRecord? FindByEpic(string tenantOwnerId, string reservedEpicId)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.TenantOwnerId == tenantOwnerId && r.ReservedEpicId == reservedEpicId);
            return found is null ? null : Clone(found);
        }
    }

    // Все записи без фильтра по арендатору (копии): startup recovery B3 — сервер не знает
    // списка арендаторов, а продолжение — серверное действие по записи её владельца.
    public IReadOnlyList<FeatureStartRecord> AllRecords()
    {
        lock (_fileLock)
            return _records.Select(Clone).ToList();
    }

    // CAS занятия продолжения (B3): только accepted-записи, none→pending. Из двух одновременных
    // сигналов «маршрут записан» ровно один получает true — проигравший не шлёт второй побудки.
    // Это единственное решение «будить ли»; дальние переходы держат Mark/Note под тем же замком.
    // reason — почему занято без сигнала маршрута (startup recovery по уже записанному маршруту,
    // хвост ревью R-B3 №2); путь сигнала reason не пишет.
    public bool TryClaimRouteContinuation(string tenantOwnerId, string reservedEpicId, string? reason = null)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.TenantOwnerId == tenantOwnerId && r.ReservedEpicId == reservedEpicId);
            if (found is null || found.State != FeatureStartState.Accepted
                || found.RouteContinuation != FeatureStartRouteContinuation.None)
                return false;
            found.RouteContinuation = FeatureStartRouteContinuation.Pending;
            found.RouteContinuationReason = TrimReason(reason);
            found.UpdatedAt = DateTime.UtcNow;
            Save();
            return true;
        }
    }

    // Закрытие продолжения (B3): переход разрешён только из pending → sent. Причина называет,
    // чем закрыто ("skipped: …", "conflict: …", null — доставлено). Записи нет или она не
    // pending — false: «доставить» уже доставленное нельзя.
    public bool MarkRouteContinuationSent(string tenantOwnerId, string reservedEpicId, string? reason = null)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.TenantOwnerId == tenantOwnerId && r.ReservedEpicId == reservedEpicId);
            if (found is null || found.RouteContinuation != FeatureStartRouteContinuation.Pending) return false;
            found.RouteContinuation = FeatureStartRouteContinuation.Sent;
            found.RouteContinuationReason = TrimReason(reason);
            found.UpdatedAt = DateTime.UtcNow;
            Save();
            return true;
        }
    }

    // Остаётся pending, причина записана (B3): отказ доставки (queue full, сбой, held) не
    // закрывает продолжение — его повторит следующее событие, resume или startup recovery.
    public void NoteRouteContinuationPending(string tenantOwnerId, string reservedEpicId, string reason)
    {
        lock (_fileLock)
        {
            var found = _records.Find(r => r.TenantOwnerId == tenantOwnerId && r.ReservedEpicId == reservedEpicId);
            if (found is null || found.RouteContinuation != FeatureStartRouteContinuation.Pending) return;
            found.RouteContinuationReason = TrimReason(reason);
            found.UpdatedAt = DateTime.UtcNow;
            Save();
        }
    }

    private static string? TrimReason(string? reason) =>
        string.IsNullOrWhiteSpace(reason) ? null : reason.Trim();

    private void Save() =>
        JsonFileStore.Save(_path, new FeatureStartFile { Version = FormatVersion, Starts = _records }, JsonOpts);

    // Файл с диска мог быть правлен руками: null-элементы и записи без ключа не роняют стор.
    private static List<FeatureStartRecord> Sanitize(FeatureStartFile file)
    {
        file.Starts = (file.Starts ?? []).Where(t => t is not null && !string.IsNullOrEmpty(t.Key)).ToList();
        return file.Starts;
    }

    private static FeatureStartRecord Clone(FeatureStartRecord r) =>
        JsonSerializer.Deserialize<FeatureStartRecord>(JsonSerializer.Serialize(r, JsonOpts), JsonOpts)!;
}
