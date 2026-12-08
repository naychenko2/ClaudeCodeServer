namespace ClaudeHomeServer.Services.Llm;

// Возможности LLM-провайдера. Provider — wire-токен для фронта ("claude" | ключ из
// LlmProviders). Отдаётся в GET /api/models (блок providers) и в session_started.
// CLI-провайдеры строятся из конфига (LlmProviderRegistry.CapabilitiesOf).
public sealed record LlmCapabilities(
    string Provider,
    string DisplayName,            // имя провайдера для UI («Claude», «DeepSeek», «GLM»)
    bool SupportsPlanMode,         // режим «План» + карточки plan_review
    bool SupportsCompact,          // /compact + compact_boundary
    bool SupportsMcp,              // MCP-серверы (tasks/dify)
    bool SupportsEffort,           // уровень reasoning effort
    bool SupportsPermissionModes,  // весь набор ClaudeMode; false → только базовые режимы
    bool SupportsImages,           // image-блоки во вложениях
    bool SupportsAgents,           // инжекция промпта .claude/agents/<name>.md
    bool HasBalance = false,       // провайдер отдаёт баланс аккаунта (/api/providers/{key}/balance)
    bool Configured = true,          // настроен ли (ключ задан ≠ пустой); для плитки «Подключённые модели»
    string? TierStrong = null,     // id модели для слота «сильная» (чипсы быстрого заполнения)
    string? TierMedium = null,     // id модели для слота «средняя»
    string? TierWeak = null,        // id модели для слота «слабая»
    // Ценовой класс провайдера (free|cheap|expensive) — правило в Core (SpendCostTiers).
    // null — класс не посчитан (провайдер вне реестра).
    string? CostTier = null,
    // Признак локального провайдера (свой GPU: vLLM/llama.cpp/Ollama) — из конфига
    // (LlmProviderConfig.IsLocal). Фронт по нему узнаёт, что провайдер локальный:
    // свои локальные ключи конфига (например «local-qwen») фронту неизвестны, а по
    // одному costTier он может ещё не различать «бесплатно» и «цена неизвестна».
    bool IsLocal = false,
    // Mid-turn input: возможность записывать уточнение человека в stdin живого прогона
    // без прерывания хода (priority=next, разрез 19ca5ac6). Это возможность транспорта
    // (CLI), а не модели: таблицы по моделям нет — через Claude CLI идут и сторонние
    // провайдеры, они наследуют её в LlmProviderRegistry.CapabilitiesOf. Решающая
    // проверка — на точке приёма по адаптеру (флаг mid-turn-steering — ось владельца).
    bool SupportsMidTurnInput = false,
    // Аккаунты провайдера (LlmProviders:{key}:Accounts) — только когда их больше одного.
    // Фронт рисует по карточке лимитов на аккаунт (/api/providers/{ключ аккаунта}/usage).
    // Ключи доступа сюда не попадают никогда: только ключ аккаунта и подпись.
    IReadOnlyList<LlmAccountInfo>? Accounts = null,
    // Может ли провайдер провести ход (Р29): единая точка резолва —
    // LlmProviderAvailability.IsAvailable. CLI-провайдер — ключ задан и провайдер
    // включён; claude — есть рабочий OAuth-профиль/подписка (пул ClaudeSubscriptions
    // либо вход основного аккаунта), а не просто наличие бинарника CLI. В ответе
    // /api/models пикер скрывает группы недоступных провайдеров. НЕ путать с
    // Configured: у claude оно всегда true (плитка поставщиков его не ломает).
    // Дефолт true — реальное значение ставит только ModelsController.
    bool Available = true);

// Аккаунт провайдера для UI: ключ («opencode-go#2», у основного — ключ провайдера) и подпись.
public sealed record LlmAccountInfo(string Key, string Label);

public static class LlmCapabilitiesCatalog
{
    public static readonly LlmCapabilities Claude = new(
        Provider: "claude",
        DisplayName: "Claude",
        SupportsPlanMode: true,
        SupportsCompact: true,
        SupportsMcp: true,
        SupportsEffort: true,
        SupportsPermissionModes: true,
        SupportsImages: true,
        SupportsAgents: true,
        TierStrong: "opus",
        TierMedium: "sonnet",
        TierWeak: "haiku",     // алиасы, а не версии: CLI резолвит их в актуальную модель аккаунта
        SupportsMidTurnInput: true); // Claude CLI читает stdin во время хода (stream-json priority=next)
}
