namespace ClaudeHomeServer.Services.Llm.External;

// Секция ExternalLlm (фича «Локальная модель как внешний LLM-провайдер», разрез a705a20b §1).
// Читается через IOptionsMonitor на каждом запросе: выключение не требует рестарта — тот же
// приём, что у LlmGatewayOptions. В шаге Ф2 файл заведён впереди фасада: стор ключей и
// админ-REST этих опций не используют, потребитель — фасад /ext/llm (шаг Ф4).
public sealed class ExternalLlmOptions
{
    public const string Section = "ExternalLlm";

    // Фасад целиком. false — маршруты /ext/llm/v1/* отвечают 404, как выключенный шлюз.
    public bool Enabled { get; set; }

    // Движки, выставленные наружу. Model — настоящее имя движка (его клиент и видит);
    // UpstreamBaseUrl — адрес vLLM НАПРЯМУЮ, не thinking-strip-proxy: прокси написан под CLI
    // хода и молча портит чужие запросы (разрез §0, «Грабля»).
    public List<ExternalEngineOptions> Engines { get; set; } = [];

    // Потолок тела запроса (байты): чужой клиент не должен выливать в память гигабайты.
    public long MaxBodyBytes { get; set; } = 4L << 20;

    // Предохранитель от петли (шаг L2): пороги детектора LoopDetector.
    // Читается живьём тем же IOptionsMonitor — смена порогов и выключение
    // не требуют рестарта.
    public ExternalLoopGuardOptions LoopGuard { get; set; } = new();
}

// Пороги детектора петли — порт констант LOOP_* из tools/thinking-strip-proxy/proxy.py:332–336.
public sealed class ExternalLoopGuardOptions
{
    // Предохранитель включён.
    public bool Enabled { get; set; } = true;

    // Слов в скользящем окне (LOOP_WINDOW).
    public int Window { get; set; } = 400;

    // Длина n-граммы, слов (LOOP_NGRAM): кандидат в петлю.
    public int Ngram { get; set; } = 10;

    // Сколько повторов n-граммы в окне — петля (LOOP_REPEATS).
    public int Repeats { get; set; } = 3;

    // Раньше этого числа значимых слов не срабатывать (LOOP_MIN_WORDS).
    public int MinWords { get; set; } = 120;

    // Столько слов обязаны дословно совпасть для подтверждения повтора
    // (LOOP_SPAN).
    public int Span { get; set; } = 30;

    // Дефолт presence_penalty запроса (шаг L3): NormalizeBody добавляет его в тело,
    // если клиент своего значения не задал. Значение же читается и в L5 —
    // repetition_penalty следующего запроса после срабатывания сторожа.
    public double PresencePenalty { get; set; } = 1.5;
}

public sealed class ExternalEngineOptions
{
    // Имя модели наружу — ровно то, что клиент пишет в поле model (разрез §1: точное
    // совпадение с Engines[].Model и вход в AllowedModels ключа, иначе 404).
    public string Model { get; set; } = "";

    // Базовый адрес vLLM-движка (например http://127.0.0.1:18020).
    public string UpstreamBaseUrl { get; set; } = "";

    // Ключ счётчика LocalEngineBusyTracker: внешняя нагрузка берёт слот ТОГО ЖЕ счётчика,
    // что и наши чаты, — второй семафор не заводят (разрез §1, «Нагрузка извне»).
    public string BusyKey { get; set; } = "";

    // Потолок одновременных внешних запросов к движку; должен быть меньше MaxConcurrentTurns
    // провайдера, чтобы чаты в очереди оставались приоритетнее.
    public int MaxConcurrent { get; set; } = 2;

    // Потолок max_tokens одного ответа: min(MaxOutputTokens, остаток квоты) — нормализация
    // тела запроса фасада (разрез §1, «Опасные параметры»).
    public int MaxOutputTokens { get; set; } = 8192;

    // Статистическая дорожка (фича «Ферма → LLM», разрез 29752e2a §0): имя дорожки из
    // каталога поллера (ILocalEngineStatsDirectory.Names — «main» или имя именованного
    // движка LocalEngines), к которой относятся запросы этого движка. Устроено как
    // LlmProviders:{key}:StatsEngine, но БЕЗ умолчания: пусто — запросы не приписываются
    // никому и, как раньше, попадают в «Прочие» той модели, где реально идут. Неявного
    // «main» (в отличие от провайдеров) нет: вывести дорожку можно было бы только из
    // BusyKey или UpstreamBaseUrl, а ни одно не доказывает привязку (разные порты могут
    // вести в один vLLM, одинаковый хост — не значит одну модель). Неизвестное имя —
    // Warning и отсутствие приписывания (fail-closed: лучше «Прочие», чем чужая дорожка).
    // Правило настройки: StatsEngine обязан называть дорожку того же vLLM, что и
    // UpstreamBaseUrl — иначе внешние строки покажутся не там, а вычитание занизит
    // «Прочие» (сверку на стенде делает человек по шагу QA).
    public string StatsEngine { get; set; } = "";
}