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
}