using System.Diagnostics;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services;

// Каталог моделей: у Claude спрашивает claude CLI актуальный список моделей аккаунта
// (control request initialize → поле models в ответе) и кэширует его; если CLI недоступен —
// отдаёт статический fallback. Модели CLI-провайдеров (LlmProviders, при заданном ApiKey):
// записи конфига (окна/цены) + опциональный опрос GET {ApiBaseUrl}/models
// (OpenAI-совместимый) — новые модели дописываются с дефолтами.
public class ModelCatalogService(LlmProviderRegistry providers, IHttpClientFactory httpFactory,
    IConfiguration config)
{
    // Опрос claude CLI можно выключить конфигом (ModelCatalog:QueryCli=false): интеграционные
    // тесты поднимают приложение десятки раз, и каждый прогрев каталога спавнил бы настоящий
    // claude.exe (мелькающие консольные окна его дочерних bash/cmd). Без опроса — Fallback.
    private readonly bool _queryCli = config.GetValue("ModelCatalog:QueryCli", true);
    // Опрос API провайдеров (GET /models) тоже можно выключить — в тестах он даёт лишние
    // задержки (каждый провайдер × таймаут 10 с при недоступности). Без опроса — только
    // модели из конфига LlmProviders.
    private readonly bool _queryProviderApis = config.GetValue("ModelCatalog:QueryProviderApis", true);
    // Показывать ли родные модели Claude в каталоге (компоузер). false — убрать группу Claude
    // из выбора моделей целиком: и ответ CLI, и жёсткий Fallback (opus/fable/sonnet/haiku).
    // Нужно, когда аккаунт Claude не используется, а CLI на хосте при этом авторизован —
    // иначе его модели висят в списке (решение Андрея 23.11.2026). Ходы с уже сохранённой
    // claude-моделью это не ломает: фильтр только на выдачу каталога.
    private readonly bool _showClaude = config.GetValue("ModelCatalog:ShowClaude", true);

    // IsCurated=false — модель обнаружена опросом API провайдера, без ручной карточки
    // (нет описания/цен); UI может свернуть такие в «другие модели».
    // ResolvedVersion — у Claude: во что CLI сейчас резолвит семейство («Opus 5.5»), только
    // для подписи; в Value версии нет никогда (храним семейство). null — CLI не сказал.
    // SupportsImages — зрение модели, если оно задано записью каталога поверх провайдера
    // (null — как у провайдера); фронт накладывает его на возможности провайдера.
    public record ModelInfo(string Value, string DisplayName, string? Description,
        string Provider = "claude", int? ContextWindow = null, bool IsCurated = true,
        string? ResolvedVersion = null, bool? SupportsImages = null, string? Name = null);

    private static readonly TimeSpan CacheTtl = TimeSpan.FromHours(6);
    private static readonly TimeSpan RetryTtl = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan QueryTimeout = TimeSpan.FromSeconds(60);

    // Семейства вместо конкретных версий — не протухают при выходе новых моделей
    private static readonly List<ModelInfo> Fallback =
    [
        new(LlmProviderRegistry.DefaultClaudeModel, "Default", null),
        .. ClaudeModelFamily.All.Select(f => new ModelInfo(f.Alias, f.DisplayName, null)),
    ];

    private readonly SemaphoreSlim _lock = new(1, 1);
    private List<ModelInfo>? _cached;
    private DateTime _cachedAt;
    // Последняя попытка опроса CLI провалилась → кэш живёт RetryTtl вместо CacheTtl
    private bool _lastQueryFailed;

    // Кэш опроса API провайдеров (GET /models) — per-provider, отдельный от кэша claude CLI
    private sealed class ProviderApiCache
    {
        public readonly SemaphoreSlim Lock = new(1, 1);
        public List<string>? Ids;
        public DateTime CachedAt;
        public bool QueryFailed;
    }

    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, ProviderApiCache> _apiCaches = new();

    // Ценовой класс провайдера (free|cheap|expensive) для /api/models: локальный движок →
    // бесплатно, claude (и подписки sub-*) → дорого, прочие облачные → дёшево. Правило живёт
    // в Core (SpendCostTiers) — здесь только прокладка, своего словаря «claude → дорого» нет.
    public string CostTierOf(LlmProviderConfig provider)
        => SpendCostTiers.OfProvider(provider.Key, provider.IsLocal);

    public async Task<IReadOnlyList<ModelInfo>> GetModelsAsync(CancellationToken ct = default)
    {
        var result = new List<ModelInfo>(await GetClaudeGroupAsync(ct));
        foreach (var p in providers.Enabled)
            await AppendProviderModelsAsync(result, p, ct);
        AppendDirectSources(result);
        // Группа Claude скрыта конфигом: в компоузере её быть не должно ни из CLI, ни из Fallback
        if (!_showClaude) result.RemoveAll(m => m.Provider == "claude");
        return result;
    }

    // Родная группа Claude (кэш опроса CLI или Fallback) БЕЗ фильтра ShowClaude — для тех, кому
    // нужен именно список путей Claude, а не выдача компоузера. ShowClaude — фильтр выдачи
    // (решение Андрея 23.11.2026: аккаунт Claude не используется, его моделей нет в выборе);
    // он не про отбор маршрутов: пикер детских путей (ChildRoutesController) обязан отдавать
    // алиасы семейств и при ShowClaude=false — иначе при настроенном детском ключе пикер пуст,
    // хотя валидатор и запуск хода такой путь принимают (единая точка отбора — ChildRoute.Evaluate,
    // она каталог не читает). Тот же кэш и та же цена, что у GetModelsAsync.
    public Task<IReadOnlyList<ModelInfo>> GetClaudeModelsAsync(CancellationToken ct = default) =>
        GetClaudeGroupAsync(ct);

    private async Task<IReadOnlyList<ModelInfo>> GetClaudeGroupAsync(CancellationToken ct)
    {
        if (!IsCacheFresh())
        {
            await _lock.WaitAsync(ct);
            try
            {
                if (!IsCacheFresh())
                {
                    List<ModelInfo>? fresh = null;
                    // Опрос CLI выключен вместе с выдачей (ShowClaude): скрытая группа остаётся
                    // доступной внутренним потребителям через Fallback — алиасы семейств, ровно
                    // то, что принимает и боевой запуск (ChildRoute.IsConcreteModel)
                    if (_queryCli && _showClaude)
                    {
                        try { fresh = await QueryCliAsync(providers.EnvKeysToClear, ct); }
                        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
                        catch (Exception ex)
                        {
                            Console.Error.WriteLine($"[ModelCatalog] Не удалось получить список моделей: {ex.Message}");
                        }
                    }

                    _lastQueryFailed = fresh is null or { Count: 0 };
                    // При провале сохраняем прежний успешный список, если он был
                    if (!_lastQueryFailed) _cached = fresh;
                    _cached ??= Fallback;
                    _cachedAt = DateTime.UtcNow;
                }
            }
            finally { _lock.Release(); }
        }
        return _cached!;
    }

    // Прямые (бесплатные) модели всех OpenAI-совместимых источников: legacy openrouter-direct
    // из OpenRouter:DirectModels + источники из CheapHttpSources:{key} с виртуальным провайдером
    // {key}-direct. openrouter-direct не переименовываем — совместимость с spend и пресетами.
    private void AppendDirectSources(List<ModelInfo> result)
    {
        AppendOpenRouterDirect(result);

        foreach (var child in config.GetSection("CheapHttpSources").GetChildren())
        {
            var sourceKey = child.Key;
            var providerKey = child["Provider"] is { Length: > 0 } p ? p : sourceKey;
            if (providers.GetByKey(providerKey) is not { Enabled: true }) continue;

            foreach (var m in child.GetSection("Models").GetChildren())
            {
                var cfg = m.Get<LlmModelConfig>();
                if (cfg is null || string.IsNullOrWhiteSpace(cfg.Id)) continue;
                result.Add(new ModelInfo(Llm.CloudCheapClient.RoutePrefix + cfg.Id, cfg.DisplayName,
                    cfg.Description, $"{sourceKey}-direct", cfg.ContextWindow, Name: cfg.Name));
            }
        }
    }

    // Модели прямого HTTP-адаптера OpenRouter (legacy) — КУРИРУЕМЫЙ список из конфига
    // OpenRouter:DirectModels, с префиксом "direct:" и виртуальным провайдером openrouter-direct.
    private void AppendOpenRouterDirect(List<ModelInfo> result)
    {
        var providerKey = config["OpenRouter:Provider"] is { Length: > 0 } p ? p : "openrouter";
        if (providers.GetByKey(providerKey) is not { Enabled: true }) return;

        foreach (var child in config.GetSection("OpenRouter:DirectModels").GetChildren())
        {
            var m = child.Get<LlmModelConfig>();
            if (m is null || string.IsNullOrWhiteSpace(m.Id)) continue;
            result.Add(new ModelInfo(Llm.CloudCheapClient.RoutePrefix + m.Id, m.DisplayName,
                m.Description, Llm.CloudCheapClient.DirectProviderKey, m.ContextWindow, Name: m.Name));
        }
    }

    // Модели провайдера: записи конфига (приоритет — несут окно/цены) + модели из его API,
    // которых в конфиге нет (с дефолтами). Без ApiKey провайдер выключен и сюда не попадает.
    private async Task AppendProviderModelsAsync(List<ModelInfo> result, LlmProviderConfig p, CancellationToken ct)
    {
        result.AddRange(p.Models.Select(m =>
            new ModelInfo(m.Id, m.DisplayName, m.Description, p.Key, m.ContextWindow,
                SupportsImages: m.SupportsImages, Name: m.Name)));

        if (!p.QueryModelsApi || string.IsNullOrWhiteSpace(p.ApiBaseUrl) || !_queryProviderApis) return;

        // API-обнаруженные модели без ручной карточки: описания нет (UI решает, как показывать —
        // напр. свернуть в «другие модели»); IsCurated=false отличает их от курируемых
        var known = new HashSet<string>(p.Models.Select(m => m.Id), StringComparer.OrdinalIgnoreCase);
        foreach (var id in await QueryProviderApiAsync(p, ct))
            if (!known.Contains(id))
                result.Add(new ModelInfo(id, id, null, p.Key, IsCurated: false));
    }

    private async Task<IReadOnlyList<string>> QueryProviderApiAsync(LlmProviderConfig p, CancellationToken ct)
    {
        var cache = _apiCaches.GetOrAdd(p.Key, _ => new ProviderApiCache());
        var ttl = cache.QueryFailed ? RetryTtl : CacheTtl;
        if (cache.Ids is not null && DateTime.UtcNow - cache.CachedAt < ttl) return cache.Ids;

        await cache.Lock.WaitAsync(ct);
        try
        {
            if (cache.Ids is not null && DateTime.UtcNow - cache.CachedAt < ttl) return cache.Ids;
            try
            {
                var client = httpFactory.CreateClient("llm-provider");
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{p.ApiBaseUrl.TrimEnd('/')}/models");
                req.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", p.ApiKey);
                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeoutCts.CancelAfter(TimeSpan.FromSeconds(10));
                using var resp = await client.SendAsync(req, timeoutCts.Token);
                resp.EnsureSuccessStatusCode();

                using var doc = JsonDocument.Parse(await resp.Content.ReadAsStringAsync(timeoutCts.Token));
                var ids = new List<string>();
                if (doc.RootElement.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Array)
                    foreach (var m in data.EnumerateArray())
                        // Только модели с префиксом провайдера: по нему резолвится провайдер
                        // (LlmProviderRegistry.ResolveByModel)
                        if (m.TryGetProperty("id", out var id) && id.GetString() is { } s
                            && s.StartsWith(p.EffectiveModelPrefix, StringComparison.OrdinalIgnoreCase))
                            ids.Add(s);
                cache.Ids = ids;
                cache.QueryFailed = false;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"[ModelCatalog] Опрос моделей {p.DisplayName} не удался: {ex.Message}");
                cache.Ids ??= [];
                cache.QueryFailed = true;
            }
            cache.CachedAt = DateTime.UtcNow;
            return cache.Ids;
        }
        finally { cache.Lock.Release(); }
    }

    private bool IsCacheFresh()
    {
        if (_cached is null) return false;
        var ttl = _lastQueryFailed ? RetryTtl : CacheTtl;
        return DateTime.UtcNow - _cachedAt < ttl;
    }

    // Короткоживущий процесс claude: шлём initialize в stdin, ждём control_response с models.
    // Системный вызов бэкенда — всегда локальная среда.
    // clearEnv — ключи провайдерского режима из реестра (см. LlmProviderRegistry.EnvKeysToClear):
    // каталог РОДНЫХ моделей надо спрашивать у Anthropic, а не у эндпоинта из системной переменной
    private static async Task<List<ModelInfo>?> QueryCliAsync(IReadOnlyList<string> clearEnv, CancellationToken ct)
    {
        var launcher = Execution.LocalProcessRunner.Instance;
        const string requestId = "model-catalog";
        using var process = launcher.Start(new Execution.ProcessSpec
        {
            FileName = launcher.ClaudeCliCommand,
            Args =
            [
                "--print", "--verbose", "--strict-mcp-config",
                "--input-format", "stream-json", "--output-format", "stream-json",
                // Хуки плагинов не нужны и плодят окна консоли на хосте
                .. Llm.Claude.ClaudeRuntimeSettings.HooksOffArgs(launcher)
            ],
            WorkingDirectory = Path.GetTempPath(),
            // Каталог родных моделей спрашиваем у Anthropic, а не у того эндпоинта,
            // на который случайно указывает системная ANTHROPIC_BASE_URL машины
            ClearEnv = clearEnv,
            StdioEncoding = new System.Text.UTF8Encoding(false),
        });
        try
        {
            _ = process.StandardError.ReadToEndAsync(ct); // дренируем, чтобы не переполнить буфер

            await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new
            {
                type = "control_request",
                request_id = requestId,
                request = new { subtype = "initialize" }
            }));
            await process.StandardInput.FlushAsync(ct);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(QueryTimeout);

            while (true)
            {
                var line = await process.StandardOutput.ReadLineAsync(timeoutCts.Token);
                if (line is null) return null; // процесс завершился, ответа не было
                if (string.IsNullOrWhiteSpace(line)) continue;

                var models = TryParseModels(line, requestId);
                if (models is not null) return models;
            }
        }
        finally
        {
            try { process.StandardInput.Close(); } catch { }
            if (!process.HasExited)
                try { process.Kill(); } catch { }
        }
    }

    internal static List<ModelInfo>? TryParseModels(string line, string requestId)
    {
        try
        {
            using var doc = JsonDocument.Parse(line);
            var root = doc.RootElement;
            if (root.GetProperty("type").GetString() != "control_response") return null;
            var resp = root.GetProperty("response");
            if (resp.GetProperty("request_id").GetString() != requestId) return null;
            if (resp.GetProperty("subtype").GetString() != "success") return null;
            if (!resp.TryGetProperty("response", out var inner) ||
                !inner.TryGetProperty("models", out var modelsEl) ||
                modelsEl.ValueKind != JsonValueKind.Array)
                return null;

            // Каталог CLI отдаёт смесь алиасов и версионных id («opus», «claude-fable-5-1[1m]»),
            // и выбор версионного пункта прибивал бы чат к версии. Сводим каждую запись к
            // семейству: value — алиас семейства, подпись — имя семейства, версия — отдельным
            // полем для подписи. Дубли по семейству схлопываются, default остаётся как есть,
            // записи вне известных семейств (opusplan, best…) в список не попадают.
            var result = new List<ModelInfo>();
            foreach (var m in modelsEl.EnumerateArray())
            {
                var value = m.TryGetProperty("value", out var v) ? v.GetString() : null;
                if (string.IsNullOrWhiteSpace(value)) continue;
                var displayName = m.TryGetProperty("displayName", out var d) ? d.GetString() : null;
                var description = m.TryGetProperty("description", out var ds) ? ds.GetString() : null;

                string key, label;
                if (value.Trim().Equals(LlmProviderRegistry.DefaultClaudeModel, StringComparison.OrdinalIgnoreCase))
                {
                    key = LlmProviderRegistry.DefaultClaudeModel;
                    label = displayName ?? "Default";
                }
                else if (ClaudeModelFamily.Resolve(value) is { } family)
                {
                    key = family.Alias;
                    label = family.DisplayName;
                }
                else continue;

                var version = ResolvedVersionOf(description);
                var idx = result.FindIndex(r => r.Value == key);
                if (idx < 0)
                    result.Add(new ModelInfo(key, label, description, ResolvedVersion: version));
                else if (result[idx].ResolvedVersion is null && version is not null)
                    result[idx] = result[idx] with { ResolvedVersion = version };
            }
            return result.Count > 0 ? result : null;
        }
        catch (JsonException) { return null; }
        catch (KeyNotFoundException) { return null; }
    }

    // Версия, в которую CLI резолвит пункт, — из описания: «Opus 5.5 · Best for…» у семейства,
    // «Use the default model (currently Opus 5.5) · …» у default. Берётся только «Семейство
    // номер» известного семейства; иная форма описания — null (подпись просто без версии).
    private static readonly System.Text.RegularExpressions.Regex VersionPattern = new(
        @"^(?<name>[A-Za-z]+)\s+(?<ver>\d+(?:\.\d+)*)\b",
        System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    private static readonly System.Text.RegularExpressions.Regex CurrentlyPattern = new(
        @"\(currently\s+(?<inner>[^)]+)\)",
        System.Text.RegularExpressions.RegexOptions.CultureInvariant
        | System.Text.RegularExpressions.RegexOptions.IgnoreCase);

    internal static string? ResolvedVersionOf(string? description)
    {
        if (string.IsNullOrWhiteSpace(description)) return null;
        var head = description.Split(" · ")[0].Trim();
        if (CurrentlyPattern.Match(head) is { Success: true } cur) head = cur.Groups["inner"].Value.Trim();
        var match = VersionPattern.Match(head);
        if (!match.Success) return null;
        var family = ClaudeModelFamily.FromAlias(match.Groups["name"].Value);
        // FamilyName, не DisplayName: у семейства подпись — человеческий тир («Сильная»),
        // а в версии нужна техническая модель («Opus 5.5»), иначе пункт теряет смысл.
        return family is null ? null : $"{family.FamilyName} {match.Groups["ver"].Value}";
    }
}
