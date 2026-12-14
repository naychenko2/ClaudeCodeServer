using System.Text.RegularExpressions;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Сторож G10 (ADR-016 §4, план §4): матрица возможностей — единственная точка правды о
/// локальности проекта. Инлайновые проверки <c>DeviceId != null</c>/<c>IsLocal</c> вне
/// <c>ProjectCapabilities</c> запрещены: каждая такая проверка — место, которое забудут
/// поправить, когда матрица изменится.
///
/// Allow-list — файл и ТОЧНОЕ число вхождений: новая проверка в уже разрешённом файле тоже
/// краснеет. Разрешены чужие смыслы тех же слов (признак локального LLM-провайдера
/// <c>LlmProviderConfig.IsLocal</c>, привязка токена хода к устройству) и разбор полей запроса.
/// </summary>
public class ProjectCapabilitiesGuardTests
{
    private static readonly Regex BackendPattern = new(
        @"\.DeviceId\s*(==|!=)\s*null"
        + @"|\.DeviceId\s+is\s+(not\s+)?null"
        + @"|\.DeviceId\s+is\s*\{"
        + @"|IsNullOr(Empty|WhiteSpace)\(\s*[A-Za-z_][A-Za-z0-9_.]*\.DeviceId\s*\)"
        + @"|\bIsLocal\b"
        // C# 8+ property pattern: is { DeviceId: not null } — DeviceId внутри скобок,
        // а не перед is (направление «expr is { Prop: not null }»). Не берём общее
        // is { ... not null }: в коде много таких (SessionManager, VideoEditor), не про
        // локальность проекта.
        + @"|\bis\s*\{[^{}]*\bDeviceId\b[^{}]*\bnot\s+null\b",
        RegexOptions.Compiled);

    private static readonly Regex FrontendPattern = new(
        @"\.deviceId\s*(===?|!==?)\s*(null|undefined)|!!\s*[A-Za-z_.]*\.deviceId\b|\bisLocal\b",
        RegexOptions.Compiled);

    // Путь от корня репозитория через «/» → число вхождений и причина
    private static readonly Dictionary<string, (int Count, string Why)> Allowed = new()
    {
        ["backend/ClaudeHomeServer.Core/Models/ProjectCapabilities.cs"] = (2, "сама матрица и её описание"),
        ["backend/ClaudeHomeServer/Controllers/ProjectsController.cs"] = (2, "разбор req.DeviceId в создании и перепривязке"),
        ["backend/ClaudeHomeServer.Llm/Gateway/TurnTokenService.cs"] = (1, "привязка токена хода к устройству"),
        ["backend/ClaudeHomeServer.DeviceAgent/Pairing/DevicePairing.cs"] = (1, "ответ сопряжения устройства, не проект"),
        // IsLocal — признак локального LLM-провайдера, к проектам не относится
        // b4f7c4e1c (ротация аккаунтов сторонних провайдеров) добавил пятое: проверка «есть
        // аккаунты» в том же условии готовности провайдера — тот же смысл «локальный
        // провайдер», что у четырёх прежних.
        // B1 фичи «Запрещённые провайдеры в локальных проектах» (beb171318) добавил шестое
        // и седьмое — ДОКУМЕНТАЦИЯ флага HiddenInLocalProjects: «НЕ смешивать с IsLocal»
        // и упоминание «Project.DeviceId != null» в описании локального проекта, не проверки.
        ["backend/ClaudeHomeServer.Core/Models/LlmProviderConfig.cs"] = (7, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Core/Services/Mcp/Http/LoopbackProxyBypass.cs"] = (1, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Llm/LocalEndpointProbe.cs"] = (2, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Llm/LlmSessionContext.cs"] = (1, "LLM-провайдер"),
        // b11741fb: развилка человеческого текста is_error по провайдеру попытки — IsLocal
        // реестра провайдеров, локальность LLM-провайдера, не проекта.
        ["backend/ClaudeHomeServer.Llm/TurnFailureText.cs"] = (1, "LLM-провайдер"),
        // B1 фичи «Запрещённые провайдеры в локальных проектах» (beb171318) — два вхождения
        // в ДОКУМЕНТАЦИИ предиката IsAllowedInProject: «Не смешивать с IsLocal» (признак
        // LLM-провайдера) и упоминание «Project.DeviceId != null» в описании, что такое
        // локальный проект, — это комментарии, а не проверки локальности.
        ["backend/ClaudeHomeServer.Llm/LlmProviderAvailability.cs"] = (2, "комментарии документации предиката B1"),
        // Девять прежних плюс три про выбор основного локального провайдера панели «Локальные
        // модели» (два комментария и p.IsLocal в OrderBy) — локальность провайдера, не проекта.
        ["backend/ClaudeHomeServer.Llm/LlmProviderRegistry.cs"] = (12, "LLM-провайдер"),
        // Признак локальности LLM-провайдера в /api/models (LlmCapabilities.IsLocal) и его
        // отдача наружу (ModelsController) — про провайдера, не про локальность проекта.
        // Третье вхождение добавил c10cafb4e (шаг H2C, допуск харнессов): комментарий
        // LlmCapabilitiesAdmission перечисляет оси модели, идущие из маршрута, — упоминание
        // поля IsLocal в документации контракта, не проверка локальности проекта.
        ["backend/ClaudeHomeServer.Core/Services/Llm/LlmCapabilities.cs"] = (3, "LLM-провайдер"),
        ["backend/ClaudeHomeServer/Controllers/ModelsController.cs"] = (3, "LLM-провайдер"),
        // Адаптер шва IModelResolver и one-shot-раннер: IsLocal — признак локального
        // LLM-провайдера для классификации расхода (Spend), не локальность проекта.
        // В раннере пять: три по гейту локальных моделей и метке LocalModel плюс комментарий
        // и переменная isLocal классификации бесплатного one-shot (1444df06e).
        ["backend/ClaudeHomeServer.Llm/LlmModelResolverAdapter.cs"] = (2, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Llm/OneShotClaudeRunner.cs"] = (5, "LLM-провайдер"),
        // UseServerGateway спрашивает provider.IsLocal (локальный LLM-провайдер), не локальность
        // проекта; гейт допуска ходов к локали (B1b) переехал в FallbackLlmSessionAdapter, из
        // ClaudeSession ушли два прежних вхождения. 4a3cc061a добавил два новых: метка локального
        // прогона IsLocalModelRun (комментарий и код) — стало 5. b11741fb добавил ещё два:
        // человеческий текст is_error по провайдеру попытки (комментарий и проверка) — стало 7.
        ["backend/ClaudeHomeServer.Llm/Claude/ClaudeSession.cs"] = (7, "LLM-провайдер"),
        // Классификация расхода one-shot: IsLocal источника — локальный LLM-провайдер, не проект.
        ["backend/ClaudeHomeServer.Llm/CloudCheapClient.cs"] = (1, "LLM-провайдер"),
        // 4a3cc061a добавил четвёртое: пауза локальных моделей в гейте допуска хода.
        // 66e0be6e7 добавил пятое: обрыв ожидания повтора CLI — локальность провайдера
        // (ResolveByModel(...) is not { IsLocal: true }), тот же смысл, что у четырёх прежних.
        // b11741fb добавил шестое: пропуск мёртвого локального шага цепочки (StepLocalDownAsync,
        // ResolveByModel(...) is { IsLocal: true }) — тот же смысл.
        ["backend/ClaudeHomeServer.Llm/FallbackLlmSessionAdapter.cs"] = (6, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Llm/Gateway/UpstreamSelector.cs"] = (1, "LLM-провайдер"),
        // Маршрут хода ребёнка (Т5b): provider.IsLocal — локальность LLM-поставщика (своей модели
        // цена не нужна), не локальность проекта. Два вхождения: Evaluate (своя модель не требует
        // цены) и IsChainStepAllowed (шаг цепочки от локального поставщика) — оба про поставщика.
        ["backend/ClaudeHomeServer.Llm/ChildRoute.cs"] = (2, "IsLocal поставщика LLM, не проекта"),
        // Кандидаты планов расхода (Б3): локальный провайдер не кандидат — его план бесплатен.
        // IsLocal здесь — локальность LLM-поставщика, не проекта.
        ["backend/ClaudeHomeServer.Llm/Plans/ProviderPlanService.cs"] = (1, "IsLocal поставщика LLM, не проекта"),
        // Одна точка модели оплаты (W2-G10, волна 2): тот же предикат исключения — локальный
        // провайдер не платят, модель оплаты им не выбирается. Два вхождения: код IsEligible
        // (p.IsLocal) и комментарий к нему — оба про LlmProviderConfig.IsLocal, не о проекте.
        ["backend/ClaudeHomeServer.Llm/Plans/ProviderBillingResolver.cs"] = (2, "IsLocal поставщика LLM, не проекта"),
        // Ручка child-routes (Т2f): kind/priced маршрута пикера строятся из IsLocal поставщика
        // (код плюс два упоминания в комментарии ручки) — локальность поставщика, не проекта.
        ["backend/ClaudeHomeServer/Controllers/ChildRoutesController.cs"] = (4, "IsLocal поставщика LLM, не проекта"),
        // Шлюз: наблюдатель метрик создаётся, когда маршрут — локальный LLM-провайдер
        // (LlmProviderConfig.IsLocal), не «локальный проект» — чужой смысл того же слова.
        // Три вхождения: два в коде (наблюдатель метрик и сборщик скорости ответа) и комментарий.
        ["backend/ClaudeHomeServer.Llm/Gateway/LlmGatewayEndpoints.cs"] = (3, "LLM-провайдер"),
        // Поллер: источник метрик выбирается по провайдеру, помеченному IsLocal (LLM-провайдер).
        // Три вхождения: код (p.IsLocal) плюс два упоминания в комментариях о выборе провайдера
        // (комментарий 01.11.2026 добавил третье) — все про локальность провайдера, не проекта.
        ["backend/ClaudeHomeServer.Llm/LocalStats/LocalModelStatsPoller.cs"] = (3, "LLM-провайдер"),
        // Подписи основного стенда панели «Локальные модели»: берутся из Stats первого провайдера с IsLocal (LLM-провайдер).
        // Два вхождения: код (p.IsLocal) плюс комментарий 01.11.2026 о выборе провайдера с Stats — оба про локальность провайдера, не проекта.
        ["backend/ClaudeHomeServer/Controllers/LocalModelStatsController.cs"] = (2, "LLM-провайдер"),
        // Очередь GPU: «какие провайдеры уступают GPU» отбираются по IsLocal провайдера
        // (LlmProviderConfig.IsLocal), не по локальности проекта — чужой смысл того же слова.
        ["backend/ClaudeHomeServer.Llm/MediaGpuYieldGate.cs"] = (1, "IsLocal провайдера GPU-очереди, не проекта"),
        // Швы оркестрации фичи: «локальный исполнитель» — персона, чья модель уходит в локального
        // провайдера (IModelResolver.IsLocal в комментарии к LocalExecutor), не локальный проект.
        ["backend/ClaudeHomeServer.Core/Services/FeatureOrchestrationSeams.cs"] = (1, "чужой смысл: локальный провайдер модели"),
        // Реализация шва: resolver.IsLocal(key) провайдера — в разборе модели персоны и модели
        // задачи (LocalTurnOf, 07.11) плюс упоминание в комментарии — все про провайдера,
        // не про локальный проект. Приватный метод переименован в IsLocalPersona (не вхождение).
        ["backend/ClaudeHomeServer/Services/LocalExecutorRoster.cs"] = (3, "чужой смысл: локальный провайдер модели"),
        // Тестовый хелпер шлюза: IsLocal — признак локального LLM-провайдера (vLLM), не проекта.
        // Жил в ClaudeHomeServer.Tests (сторож его пропускал как .Tests); переехал в TestKit.Host (шаг 3.3).
        ["backend/ClaudeHomeServer.TestKit.Host/GatewayTestKit.cs"] = (2, "LLM-провайдер"),
        // Учёт расхода: «бесплатный» определяется по IsLocal провайдера (LlmProviderConfig),
        // не по локальности проекта — вертикаль Spend и её швы.
        ["backend/ClaudeHomeServer.Core/Services/Llm/IModelResolver.cs"] = (3, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Core/Models/SpendRecord.cs"] = (2, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Spend/SpendStore.cs"] = (1, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Spend/SpendMaintenanceService.cs"] = (4, "LLM-провайдер"),
        ["backend/ClaudeHomeServer/Services/SpendMapping.cs"] = (2, "LLM-провайдер"),
        // Сборщик скорости ответа отсекает локальные провайдеры (свой движок) из облачной
        // выборки — IsLocal провайдера, не локальность проекта.
        ["backend/ClaudeHomeServer.Spend/SpendAnswerSpeedService.cs"] = (1, "LLM-провайдер"),
        // Слой Execution (4a3cc061a): метка LocalModel в ProcessSpec и slice ходов локального
        // провайдера в IsolationOptions — оба комментария о провайдере LLM, не о проекте.
        ["backend/ClaudeHomeServer.Core/Services/Execution/ProcessSpec.cs"] = (1, "LLM-провайдер"),
        ["backend/ClaudeHomeServer.Core/Services/Execution/IsolationOptions.cs"] = (1, "LLM-провайдер"),
        // Ценовой класс провайдера (/api/models): локальный LLM-провайдер → бесплатно.
        ["backend/ClaudeHomeServer/Services/ModelCatalogService.cs"] = (1, "LLM-провайдер"),
        // F1 (вынос providerKeyOf в modelCatalog, 748eba9d3): чтение isLocal провайдера
        // из каталога (capability движка) — тот же класс «чужой смысл», что isLocal
        // в models.ts ниже; к локальности проекта не относится.
        ["frontend/src/lib/modelCatalog.ts"] = (1, "LLM-провайдер"),
        // Фронт: признак локальности LLM-провайдера (isLocal в capabilities провайдера)
        // — про провайдера, не про локальность проекта. B4 фичи «Запрещённые провайдеры
        // в локальных проектах» добавил второе: комментарий localProjectCatalogId —
        // «не deviceId и не isLocal движка» (локальность проекта решает матрица
        // capabilities, host='device'), упоминание чужих смыслов, не проверка.
        // cef06c599 (подписи локальных моделей сходятся на Name каталога) добавил
        // третье и четвёртое: комментарий И2 («isLocal — признак с бэка, по ключу не
        // угадываем») и чтение провайдера в этой подписи (_providers[...].isLocal) —
        // тот же класс «LLM-провайдер», что уже разрешён для LlmProviderConfig.cs.
        ["frontend/src/lib/models.ts"] = (4, "LLM-провайдер"),
        ["frontend/src/lib/spendSources.ts"] = (6, "LLM-провайдер"),
        // Фича «одна карточка провайдера» (spend-provider-card) добавила четыре вхождения:
        // ценовые подписи и карточки строятся по caps.isLocal провайдера, не по проекту.
        ["frontend/src/features/modelsSpend/QuotasTab.tsx"] = (14, "LLM-провайдер"),
        // Пикер модели в композере: группа «Локальные» собирается по isLocal провайдера
        // (providerCapsByKey(...).isLocal) — локальность провайдера, не проекта.
        // cc0868c65 («имена локальных моделей из настроек») добавил ещё семь вхождений:
        // modelClass/ModelIcon принимают isLocal, catalogIsLocalProvider, подпись группы
        // «Локальные» и комментарии о проекции каталога — всё локальность LLM-провайдера.
        ["frontend/src/components/ComposerModelPicker.tsx"] = (9, "LLM-провайдер"),
    };

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null
               && !Directory.Exists(Path.Combine(dir.FullName, ".git"))
               && !File.Exists(Path.Combine(dir.FullName, ".git")))
            dir = dir.Parent;
        return dir?.FullName ?? throw new InvalidOperationException("Корень репозитория не найден");
    }

    private static bool IsSkipped(string relative)
    {
        var parts = relative.Split('/');
        return parts.Any(p => p is "bin" or "obj" or "node_modules" or "__tests__")
            || parts.Any(p => p.EndsWith(".Tests", StringComparison.Ordinal))
            || relative.Contains(".test.", StringComparison.Ordinal);
    }

    // Файлы с вхождениями: относительный путь → число
    internal static Dictionary<string, int> Scan(string root)
    {
        var hits = new Dictionary<string, int>(StringComparer.Ordinal);
        void Walk(string dir, string[] exts, Regex pattern)
        {
            foreach (var file in Directory.EnumerateFiles(Path.Combine(root, dir), "*", SearchOption.AllDirectories))
            {
                if (!exts.Contains(Path.GetExtension(file))) continue;
                var relative = Path.GetRelativePath(root, file).Replace('\\', '/');
                if (IsSkipped(relative)) continue;
                var count = pattern.Matches(File.ReadAllText(file)).Count;
                if (count > 0) hits[relative] = count;
            }
        }
        Walk("backend", [".cs"], BackendPattern);
        Walk(Path.Combine("frontend", "src"), [".ts", ".tsx"], FrontendPattern);
        return hits;
    }

    [Fact]
    [Trait("Category", "Slow")]
    public void ПроверкиЛокальностиПроекта_ТолькоВМатрице()
    {
        var hits = Scan(RepoRoot());

        var violations = hits
            .Where(h => !Allowed.TryGetValue(h.Key, out var a) || h.Value > a.Count)
            .Select(h => $"{h.Key}: {h.Value}")
            .ToList();

        violations.Should().BeEmpty(
            "локальность проекта спрашивают только через ProjectCapabilities (сторож G10, ADR-016 §4); "
            + "чужой смысл того же слова — строка в allow-list с точным числом вхождений");
    }

    [Fact]
    public void AllowList_НеПротух()
    {
        var hits = Scan(RepoRoot());

        // Разрешение, под которым вхождений стало меньше, — дыра на будущее: туда молча
        // встанет новая проверка. Число правится вниз вместе с кодом.
        var stale = Allowed
            // Запись с числом 0 («строго ни одного») протухнуть не может — она и есть ноль
            .Where(a => hits.GetValueOrDefault(a.Key) < a.Value.Count)
            .Select(a => $"{a.Key}: ожидалось {a.Value.Count}, найдено {hits.GetValueOrDefault(a.Key)}")
            .ToList();

        stale.Should().BeEmpty();
    }

    [Theory]
    [InlineData("if (project.DeviceId != null) return;")]
    [InlineData("if (p.DeviceId is not null) { }")]
    [InlineData("var local = p.DeviceId is { } d;")]
    [InlineData("if (!string.IsNullOrEmpty(project.DeviceId)) { }")]
    [InlineData("if (project.IsLocal) { }")]
    // C# 8+ property pattern: оба направления — «expr.Prop is { not null }» (свойство
    // перед is) и «expr is { Prop: not null }» (свойство внутри скобок).
    [InlineData("if (project.DeviceId is { not null }) { return false; }")]
    [InlineData("if (project is { DeviceId: not null }) { return false; }")]
    public void Шаблон_ЛовитИнлайновуюПроверку(string line) =>
        BackendPattern.IsMatch(line).Should().BeTrue();

    [Theory]
    [InlineData("if (project.deviceId !== null) {}")]
    [InlineData("const on = !!project.deviceId;")]
    [InlineData("if (isLocal) {}")]
    public void ШаблонФронта_ЛовитИнлайновуюПроверку(string line) =>
        FrontendPattern.IsMatch(line).Should().BeTrue();
}
