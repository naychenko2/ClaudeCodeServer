using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services.Llm.External;

// Счётчик допущенных внешних запросов фасада /ext/llm (фича «Ферма → LLM», разрез 29752e2a §1).
// Это НЕ второй семафор: он ничего не ограничивает и только считает — сколько запросов
// каждой площадки сейчас у движка и каким был максимум одновременных с прошлого взятия.
//
// Учёт включается фасадом ТОЛЬКО после допуска к слоту движка (TryEnter успешен): всё,
// что отклонено раньше (401/403/404/413/400, 429 по квоте, 503 «занята»), не считается.
// Токен Begin закрывается при ЛЮБОМ исходе проксирования (штатный конец, обрыв клиента,
// разрыв движка, срабатывание сторожа петли, исключение) — using; освобождение
// одноразовое (образец — Slot в LocalEngineBusyTracker): повторный Dispose — no-op.
//
// Дорожка в токене: токен помнит дорожку, выбранную на Begin. Если IOptionsMonitor сменит
// StatsEngine движка посреди запроса, End вычтет счётчик с той же дорожки — запрос не
// «переедет» на новую.
//
// Конкурентность: ОДИН замок на весь счётчик (образец — ExternalQuotaLedger: единый замок
// сильнее поключевого, а состояние маленькое). Записи — по паре (дорожка, ключ): при
// достижении нуля запись удаляется, словарь не растёт. Имя ключа берётся последнее при
// Begin (переименование площадки подхватывается следующим запросом). Состояние дорожек
// не удаляется: имён дорожек ограничено конфиг (каталог поллера), а пик дорожки живёт
// до следующего взятия.
//
// В лог счётчик ничего не пишет: ни имени, ни id ключа (разрез 29752e2a §5 — наружу идут
// только имя и число, и то через admin-only REST).
public sealed class ExternalLoadMeter
{
    private readonly IOptionsMonitor<ExternalLlmOptions> _options;
    // Каталог дорожек: реализацию держит LocalModelStatsPoller, а в S3-track поллер станет
    // потребителем счётчика — прямой резолв в конструкторе замкнул бы цикл
    // poller → meter → ILocalEngineStatsDirectory → poller. Шов ленивый (Lazy<>, ADR-014
    // «DI-цикл через фабрики», образец — LlmSessionAdapterFactory): резолв переносится на
    // первый вызов IsAttributed, когда контейнер уже построен.
    private readonly Lazy<ILocalEngineStatsDirectory> _statsDirectory;
    private readonly Lock _lock = new();

    // Счётчики по паре (дорожка, ключ площадки); запись удаляется при нуле.
    private readonly Dictionary<(string Track, string KeyId), Entry> _entries = new();

    // Состояние дорожек: текущее число запросов и пик с прошлого взятия.
    private readonly Dictionary<string, TrackState> _tracks = new(StringComparer.Ordinal);

    public ExternalLoadMeter(IOptionsMonitor<ExternalLlmOptions> options,
        Lazy<ILocalEngineStatsDirectory> statsDirectory)
    {
        _options = options;
        _statsDirectory = statsDirectory;
    }

    /// <summary>
    /// Допуск запроса: +1 к счётчику пары (дорожка, ключ). Токен закрывается при любом
    /// исходе проксирования; освобождение одноразовое, повторный Dispose — no-op.
    /// </summary>
    public IDisposable Begin(string track, string keyId, string keyName)
    {
        lock (_lock)
        {
            var state = TrackStateFor(track);
            if (!_entries.TryGetValue((track, keyId), out var entry))
            {
                entry = new Entry();
                _entries[(track, keyId)] = entry;
            }
            entry.Count++;
            entry.Name = keyName;
            state.Current++;
            state.PeakSinceTake = Math.Max(state.PeakSinceTake, state.Current);
            return new Token(this, track, keyId);
        }
    }

    /// <summary>Кто сейчас на дорожке: пары «имя ключа — число запросов» (снимок).</summary>
    public IReadOnlyList<ExternalKeyLoad> Active(string track)
    {
        lock (_lock)
            return _entries
                .Where(kv => string.Equals(kv.Key.Track, track, StringComparison.Ordinal))
                .OrderBy(kv => kv.Value.Name, StringComparer.Ordinal)
                .Select(kv => new ExternalKeyLoad(kv.Value.Name, kv.Value.Count))
                .ToList();
    }

    /// <summary>
    /// Пик одновременных запросов с прошлого взятия; сбрасывается к текущему значению —
    /// запрос, длящийся через несколько точек кольца, попадёт в обе (контракт S3-track:
    /// TakePeak отдаёт максимум с прошлого взятия и сбрасывает к текущему).
    /// </summary>
    public int TakePeak(string track)
    {
        lock (_lock)
        {
            if (!_tracks.TryGetValue(track, out var state)) return 0;
            var peak = state.PeakSinceTake;
            state.PeakSinceTake = state.Current;
            return peak;
        }
    }

    /// <summary>Выбрасывает накопленный пик дорожки: сброс к текущему значению.</summary>
    public void ResetPeakAfterGap(string track)
    {
        lock (_lock)
        {
            if (_tracks.TryGetValue(track, out var state))
                state.PeakSinceTake = state.Current;
        }
    }

    /// <summary>
    /// Привязана ли дорожка к внешнему движку: фасад включён (Enabled), дорожка есть в
    /// каталоге поллера (ILocalEngineStatsDirectory.Names — та же проверка, что у фасада
    /// в ResolveTrack: неизвестная дорожка fail-closed, запросы не приписываются) и какой-
    /// нибудь движок явно указал этот StatsEngine. Пустое имя — false. Потребитель
    /// (S3-track) по этому признаку различает «привязано и тихо» (ExternalActive=0)
    /// и «не привязано» (null — нет данных).
    /// </summary>
    public bool IsAttributed(string track)
    {
        if (string.IsNullOrWhiteSpace(track)) return false;
        var opts = _options.CurrentValue;
        if (!opts.Enabled) return false;
        return _statsDirectory.Value.Names.Any(n => string.Equals(n, track, StringComparison.Ordinal))
            && opts.Engines.Any(e => !string.IsNullOrWhiteSpace(e.StatsEngine)
                && string.Equals(e.StatsEngine.Trim(), track, StringComparison.Ordinal));
    }

    // Снятие запроса со счётчика: −1 к паре (дорожка, ключ) и к текущему значению
    // дорожки; при нуле запись удаляется — словарь не растёт (разрез 29752e2a §1).
    private void Release(string track, string keyId)
    {
        lock (_lock)
        {
            if (_tracks.TryGetValue(track, out var state) && state.Current > 0)
                state.Current--;
            if (_entries.TryGetValue((track, keyId), out var entry))
            {
                entry.Count--;
                if (entry.Count <= 0)
                    _entries.Remove((track, keyId));
            }
        }
    }

    private TrackState TrackStateFor(string track)
    {
        if (!_tracks.TryGetValue(track, out var state))
        {
            state = new TrackState();
            _tracks[track] = state;
        }
        return state;
    }

    // Освобождение ровно один раз (образец — Slot в LocalEngineBusyTracker): повторный
    // Dispose иначе увёл бы счётчик в минус. Дорожка и ключ — с момента Begin: смена
    // StatsEngine посреди запроса не переносит End на другую дорожку.
    private sealed class Token(ExternalLoadMeter owner, string track, string keyId) : IDisposable
    {
        private int _released;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) == 0)
                owner.Release(track, keyId);
        }
    }

    private sealed class Entry
    {
        public int Count;
        public string Name = "";
    }

    private sealed class TrackState
    {
        public int Current;
        public int PeakSinceTake;
    }
}

// Строка «кто сейчас на модели»: имя площадки и число её запросов на дорожке. Наружу
// идут только имя и число — ни id, ни префикса, ни хеша (разрез 29752e2a §4).
public sealed record ExternalKeyLoad(string Name, int Requests);