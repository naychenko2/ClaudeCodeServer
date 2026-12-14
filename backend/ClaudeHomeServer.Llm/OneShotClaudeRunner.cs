using System.Text;
using System.Threading;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using Microsoft.Extensions.Logging;

namespace ClaudeHomeServer.Services.Llm;

// Абстракция one-shot вызова LLM — для мокирования в тестах.
// В DI интерфейс указывает на тот же singleton OneShotClaudeRunner.
public interface IOneShotRunner
{
    // Модель ненастроенного провайдера тихо заменяется дефолтом claude
    string? NormalizeModel(string? model);

    // ownerId — владелец вызова: его среда исполнения определяет, где запустится claude
    // (локально или в песочнице). null — системный вызов, всегда локально.
    // effort — усилие рассуждения (--effort), для моделей с его поддержкой.
    // label — подпись операции для аналитики расхода (ключ фонового действия).
    Task<string> RunAsync(string prompt, string? model = null,
        TimeSpan? timeout = null, CancellationToken ct = default,
        string? ownerId = null, string? effort = null, string? label = null);

    // То же, но с расходом вызова — для мест, которые показывают пользователю цену генерации.
    Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
        TimeSpan? timeout = null, CancellationToken ct = default,
        string? ownerId = null, string? effort = null, string? label = null);

    // B5 (фича «Запрещённые провайдеры в локальных проектах»): то же с признаком
    // ЛОКАЛЬНОГО проекта. В локальном проекте модель провайдера с флагом
    // LlmProviderConfig.HiddenInLocalProjects деградирует в дефолт CLI (claude) —
    // так же, как модель выключенного провайдера в NormalizeModel: фоновый вызов
    // не должен достигать запрещённого провайдера. Признак — НА ВЫЗОВ. Тело по
    // умолчанию делегирует методу без признака (заглушки не меняются, образец —
    // ICheapTextRunner). Вызывающие проставляют его через ProjectCapabilities.IsDeviceBound.
    Task<string> RunAsync(string prompt, string? model, TimeSpan? timeout, CancellationToken ct,
        string? ownerId, string? effort, string? label, bool localProject)
        => RunAsync(prompt, model, timeout, ct, ownerId, effort, label);

    Task<OneShotResult> RunDetailedAsync(string prompt, string? model, TimeSpan? timeout,
        CancellationToken ct, string? ownerId, string? effort, string? label, bool localProject)
        => RunDetailedAsync(prompt, model, timeout, ct, ownerId, effort, label);
}

// Общий раннер одноразовых вызовов claude --print (без сессии): промпт через stdin,
// ответ — stdout целиком. Модель стороннего провайдера подключается env-оверрайдами
// (LlmProviderRegistry.BuildCliEnv). Рабочая папка — пустая temp (claude не получает
// доступ к файлам). Используется сводками «Что нового» (ChangelogService),
// генерациями задач и заметок, персонами (ask/характер).
public sealed class OneShotClaudeRunner(LlmProviderRegistry llmProviders, ILauncherFactory launchers,
    IConfiguration config, Spend.ISpendCollector? spend = null,
    ITierModelResolver? appSettings = null,
    UserModelTierResolver? userTiers = null,
    ClaudeSubscriptionPool? subscriptionPool = null,
    SubscriptionActivityTracker? activity = null,
    ILogger<OneShotClaudeRunner>? logger = null,
    LocalEngineBusyTracker? localGate = null,
    ClaudeHomeServer.Services.ChildMode.IChildModePolicy? childPolicy = null,
    ModelAssignmentResolver? assignment = null) : IOneShotRunner
{
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(120);

    // Рубильник на случай CLI старее флага --no-session-persistence (см. BuildArgs): CLI
    // валидирует аргументы и падает с кодом 1 на незнакомом, а в песочнице при выключенном
    // Sandbox:UseHostCli (или без каталога версий хоста) CLI берётся из образа и может быть
    // старее хостового. true — вернуть прежнее поведение с записью транскриптов.
    private readonly bool _persistSessions = config.GetValue("Claude:PersistOneShotSessions", false);
    private int _spendNullWarned;

    // Авто-деградация: CLI не игнорирует незнакомый аргумент, а падает с кодом 1. Образ
    // песочницы собирается отдельно от хоста и может нести версию без флага — тогда КАЖДЫЙ
    // фоновый вызов container-пользователя обрывался бы, а наружу это выглядит как «сводки не
    // генерятся» при живом сервере (так уже было с мертвым MultiEdit в deny-правилах). Первый
    // такой отказ переводит раннер в режим без флага до конца жизни процесса: работающие
    // фоновые задачи важнее экономии файлов. Рубильник в конфиге остается ручным дублером.
    private static volatile bool _flagUnsupported;

    // Отказ именно из-за нашего флага, а не по другой причине (не логин, не таймаут).
    // internal — покрыто тестом: строку ошибки CLI руками в тесте не воспроизвести иначе.
    internal static bool LooksLikeUnknownSessionFlag(string detail) =>
        detail.Contains("no-session-persistence", StringComparison.OrdinalIgnoreCase)
        && (detail.Contains("unknown", StringComparison.OrdinalIgnoreCase)
            || detail.Contains("unrecognized", StringComparison.OrdinalIgnoreCase)
            || detail.Contains("unexpected", StringComparison.OrdinalIgnoreCase)
            || detail.Contains("не поддерж", StringComparison.OrdinalIgnoreCase));

    // Исключение по frozen-stderr умершего systemd-run (гонка заморозки, см. вызов в RunCliAsync).
    // internal — покрыто тестом: живой отказ systemd-run в замороженном срезе руками не воспроизвести.
    internal static IsolationUnavailableException FrozenUnitRefusal(string detail) =>
        new(IsolationUnavailableException.SliceFrozen,
            $"Не могу запустить изолированный процесс: slice заморожен ({detail})");

    // Модель ненастроенного провайдера тихо заменяется дефолтом claude —
    // генерация не должна падать из-за отсутствующего ключа. Подстановка слота (ResolveModel)
    // модель не проверяет: слот подставляется как есть, а деградация модели без провайдера —
    // на границе запуска CLI (см. RunCliAsync, Р39).
    public string? NormalizeModel(string? model) =>
        llmProviders.ResolveByModel(model) is { Enabled: false } ? null : model;

    // Итоговая модель вызова: не задана вызывающим = слот «средняя» (генеричный one-shot
    // без контекста места; вызовы С контекстом резолвят модель у себя — CheapTextRunner по
    // маршруту действия, PersonaAskService по месту «чат с персоной»). NormalizeModel — ПОСЛЕ
    // подстановки: слот тоже может указывать на модель провайдера без ключа, и такой вызов
    // обязан деградировать в дефолт CLI, а не падать.
    // internal — точка подстановки покрыта тестом без запуска процесса.
    internal string? ResolveModel(string? model, string? ownerId = null) =>
        NormalizeModel(ExpandMarker(
            string.IsNullOrWhiteSpace(model)
                ? userTiers?.ModelFor(ModelTier.Medium, ownerId) ?? appSettings?.TierModel(ModelTier.Medium)
                : model,
            ownerId));

    // B5 (фича «Запрещённые провайдеры в локальных проектах»): в локальном проекте модель
    // провайдера с флагом HiddenInLocalProjects деградирует в дефолт CLI (null) — так же,
    // как модель выключенного провайдера в NormalizeModel. ProviderKeyOf здесь не нужен:
    // ResolveByModel отдаёт провайдера реестра, у которого Key уже ключ провайдера
    // (аккаунтные ключи живут внутри Accounts владельца модели). Без признака — как есть.
    // internal — точка деградации покрыта тестом без запуска процесса.
    internal string? DegradeHiddenProviderModel(string? model, bool localProject) =>
        localProject && llmProviders.ResolveByModel(model) is { HiddenInLocalProjects: true }
            ? null : model;

    // Маркер (preset:{id} / tier:*) — НЕ модель: отданный в CLI как есть, он роняет вызов
    // unrecognized_model (прод 05–06.12: ночь-судья вики легла на preset-маркере из слота
    // «средняя» владельца — шаг 1 маршрута упал, и подстановка слота отправила маркер в CLI).
    // Разворот — та же единственная точка, что и у фоновых маршрутов:
    // ModelAssignmentResolver.ExpandModelChain (preset → шаги цепочки, tier → слот владельца,
    // защита от цикла «слот ↔ пресет»). Пустой разворот (битая ссылка, нет точки разворота) —
    // warning + дефолт CLI (fail-open вниз, ADR-007 §3), а не падение хода.
    private string? ExpandMarker(string? value, string? ownerId)
    {
        if (value is null
            || !(LocalActionOverridesStore.IsPresetRoute(value)
                || LocalActionOverridesStore.ParseTierRoute(value) is not null))
            return value;
        var expanded = assignment?.ExpandModelChain(value, ownerId).FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(expanded)) return expanded;
        logger?.LogWarning(
            "one-shot: маркер {Model} не развернулся в модель — вызов идёт на дефолт CLI", value);
        return null;
    }

    // Р39: слот может указывать на модель, которой ни у одного провайдера нет (секцию
    // LlmProviders заполнили позже слотов — так было на площадке RR 08.12). BuildCliEnv
    // такую модель не маршрутизирует, и вызов шёл бы native Claude с чужим id: у живой
    // подписки 404, без подписки «Not logged in» — фоновые one-shot (retitle) стояли
    // на «Not logged in». Деградация — дефолт CLI, та же, что у выключенного провайдера
    // в NormalizeModel. Родные модели Claude идут как есть: нативный вызов для них легален.
    // ResolveByModel (внутри BuildCliEnv) вызывается ПЕРЕД IsNativeClaudeModel — порядок
    // обязателен. Зовётся после ResolveModel/ResolveWindowAlias: модель выключенного
    // провайдера уже отсеяна NormalizeModel, поэтому BuildCliEnv здесь не бросает.
    internal string? RouteModel(string? model, string? label = null)
    {
        if (model is null
            || llmProviders.BuildCliEnv(model) is not null
            || LlmProviderRegistry.IsNativeClaudeModel(model))
            return model;
        logger?.LogWarning(
            "one-shot {Label}: модель {Model} не относится ни к одному настроенному провайдеру — вызов идёт на дефолт CLI",
            label, model);
        return null;
    }

    // Окно 1M к семейству дописывает пул, если хоть одна живая подписка его тянет (Pick по
    // модели с окном потом выберет именно такую); иначе семейство уходит голым, в 200K. Без
    // пула — окно не дописываем (способность аккаунта неизвестна, безопасный 200K). Фоновым
    // one-shot действиям (теги, сводки, заголовки) 200K хватает с запасом.
    private string? ResolveWindowAlias(string? model) =>
        subscriptionPool is not null
            ? subscriptionPool.LaunchModel(model)
            : LlmProviderRegistry.StripClaudeWindowAlias(model);

    // Env процесса + ключ аккаунта пула, которым реально пойдёт вызов (PoolSubKey = null —
    // сторонний провайдер ИЛИ пул пуст/недоступен). Родная модель Claude (BuildCliEnv не нашёл
    // стороннего провайдера) при непустом пуле подписок выбирает аккаунт так же, как это делает
    // живой чат (ClaudeSession) — иначе фон всегда бил бы в основной аккаунт мимо пула (диагноз
    // задачи). internal — тестируется без запуска процесса (подменить его в тестах нечем).
    //
    // Env == null — ОТКАЗ вызова (обязательный пункт 2 ревью b5ef6e28): запись пула не может
    // обслужить ход, и фоновый one-shot не стартует вовсе. Раньше при пустом auth вызов
    // уходил без подписочного env — на учётку хоста (~/.claude/.credentials.json), чужой
    // квотой; теперь RunCliAsync по null-env возвращает пустой результат, процесс не запускает.
    //
    // У РОДНОГО Claude (обе ветки: основной аккаунт и аккаунт пула) добавляем окно контекста
    // фактической модели — сторонним его уже поставил BuildCliEnv по каталогу. Модель сюда
    // приходит после ResolveWindowAlias, т.е. ровно та, что уедет в --model.
    internal (IReadOnlyDictionary<string, string>? Env, string? PoolSubKey) ResolveEnv(string? model)
    {
        var env = llmProviders.BuildCliEnv(model);
        if (env is not null) return (env, null);

        var native = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = LlmProviderRegistry.ClaudeContextWindowValue(model),
        };
        if (subscriptionPool?.HasExtra != true) return (native, null);

        var subKey = subscriptionPool.Pick(model);
        // Маршрут (SUB-2KEY) резолвит пул: фоновый one-shot жжёт API-маршрут (кредиты)
        // только когда OAuth-маршрут записи мёртв — пока он жив, ResolveAuth возвращает
        // OAuth (требование A8). Пустой auth — запись не обслужит ход: отказ (env null).
        var subAuth = subscriptionPool.ResolveAuth(subKey);
        if (subAuth is null) return (null, null);
        // Хвост ревью b5ef6e28: резервный API-ключ для ФОНА выключен по умолчанию — фоновые
        // one-shot (теги, сводки, память) не жгут API-кредиты, пока OAuth-маршрут выбыл.
        // Включение — ClaudeSubscriptions:ApiFallbackForBackground=true. Записи «только API»
        // (IsFallbackApiRoute=false) не затронуты: API-ключ там — основной маршрут, не резерв.
        // Интерактивные ходы (ClaudeSession) резерв используют всегда, флаг на них не действует.
        if (subAuth.Route == ClaudeSubRoute.Api
            && subscriptionPool.IsFallbackApiRoute(subKey)
            && !subscriptionPool.AllowApiFallbackForBackground)
            return (null, null);
        var oauthEnv = llmProviders.BuildOAuthCliEnv(subKey, subAuth.OAuthToken, subAuth.ApiKey, model);
        if (oauthEnv is null) return (null, null);

        foreach (var (k, v) in oauthEnv) native[k] = v;
        return (native, subKey);
    }

    // Env запуска = маршрут модели + потолки внутренних повторов CLI (LlmProviders:Retry), как в
    // ходе чата (ClaudeSession). Без них фон шёл на дефолтных 10 повторах CLI: ClearEnv вычищает
    // ручки повторов из окружения, а поставить их было некому — квотный 429 провайдера держал
    // фоновое действие минутами, прежде чем CheapTextRunner уводил его дальше по цепочке
    // (разбор 2026-12-03). Ручки идут ПОСЛЕ маршрута: ExtraEnv провайдера их не перебивает.
    internal IReadOnlyDictionary<string, string> WithRetryCeilings(IReadOnlyDictionary<string, string>? routeEnv)
    {
        var env = routeEnv is null
            ? new Dictionary<string, string>(StringComparer.Ordinal)
            : new Dictionary<string, string>(routeEnv, StringComparer.Ordinal);
        foreach (var (k, v) in llmProviders.RetryCeilings) env[k] = v;
        return env;
    }

    public async Task<string> RunAsync(string prompt, string? model = null,
        TimeSpan? timeout = null, CancellationToken ct = default,
        string? ownerId = null, string? effort = null, string? label = null) =>
        (await RunCliAsync(prompt, model, timeout, ct, ownerId, effort, label)).Text;

    // Перегрузки с признаком локального проекта (B5) — семантика на шве IOneShotRunner.
    public async Task<string> RunAsync(string prompt, string? model, TimeSpan? timeout,
        CancellationToken ct, string? ownerId, string? effort, string? label, bool localProject) =>
        (await RunCliAsync(prompt, model, timeout, ct, ownerId, effort, label, localProject: localProject)).Text;

    public Task<OneShotResult> RunDetailedAsync(string prompt, string? model = null,
        TimeSpan? timeout = null, CancellationToken ct = default,
        string? ownerId = null, string? effort = null, string? label = null) =>
        RunCliAsync(prompt, model, timeout, ct, ownerId, effort, label);

    public Task<OneShotResult> RunDetailedAsync(string prompt, string? model, TimeSpan? timeout,
        CancellationToken ct, string? ownerId, string? effort, string? label, bool localProject) =>
        RunCliAsync(prompt, model, timeout, ct, ownerId, effort, label, localProject: localProject);

    // Вызов с картинками на входе (разметка фото, ADR-027 §4): сообщение уходит в stdin как
    // stream-json с image-блоками. Способность модели видеть картинки проверяет вызывающий
    // (ImageLabeler) — раннер её не знает.
    public Task<OneShotResult> RunWithImagesAsync(string prompt, IReadOnlyList<ImageLabelInput> images,
        string? model = null, TimeSpan? timeout = null, CancellationToken ct = default,
        string? ownerId = null, string? label = null) =>
        RunCliAsync(prompt, model, timeout, ct, ownerId, null, label, images);

    // Формат всегда json: раньше текстовый путь шёл без него, но аналитике расхода нужен
    // usage КАЖДОГО вызова, а его отдаёт только json-ответ. Потребители RunAsync по-прежнему
    // получают чистый текст (result из json).
    private async Task<OneShotResult> RunCliAsync(string prompt, string? model,
        TimeSpan? timeout, CancellationToken ct, string? ownerId, string? effort, string? label,
        IReadOnlyList<ImageLabelInput>? images = null, bool localProject = false)
    {
        // И2 + п.18 (ADR-041): фоновый one-shot идёт по подписке пула/основной, а у ребёнка
        // подписки нет никогда. Последний рубеж для ВСЕХ потребителей раннера (CheapTextRunner
        // отсекает раньше; прямые вызовы — персоны, разметка фото — упираются сюда): процесс не
        // стартует, ответ пустой — то же «без ответа», которое потребители уже умеют разбирать.
        if (!string.IsNullOrEmpty(ownerId) && childPolicy?.For(ownerId) is not null)
        {
            logger?.LogInformation("one-shot {Label}: владелец в детском режиме — вызов не выполняется", label);
            return new OneShotResult("", null, 0);
        }
        var launcher = launchers.ForOwner(ownerId);
        var workDir = Path.Combine(launcher.HostTempDir, "claude-oneshot");
        Directory.CreateDirectory(workDir);

        // Модель не задана вызывающим = «по умолчанию»: подставляем глобальную настройку.
        // ДО BuildArgs и BuildCliEnv — env маршрутизации обязан считаться от итоговой модели,
        // иначе glm/kimi из настройки уехали бы на эндпоинт Anthropic
        model = ResolveModel(model, ownerId);
        // Резолв окна [1m] — тоже до BuildArgs/ResolveEnv: и --model, и выбор подписки пула
        // (Pick) должны сходиться на одной модели (иначе Pick по opus[1m] выбрал бы 1M-аккаунт,
        // а --model ушёл бы срезанным opus, или наоборот).
        model = ResolveWindowAlias(model);
        // B5 (фича «Запрещённые провайдеры в локальных проектах»): в локальном проекте
        // модель провайдера с флагом HiddenInLocalProjects деградирует в дефолт CLI —
        // так же, как модель выключенного провайдера в NormalizeModel.
        var routed = DegradeHiddenProviderModel(model, localProject);
        if (routed is null && model is not null)
            logger?.LogInformation(
                "one-shot {Label}: модель {Model} — провайдер запрещён в локальном проекте, вызов идёт на дефолт CLI",
                label, model);
        model = routed;
        model = RouteModel(model, label);

        var withFlag = !_persistSessions && !_flagUnsupported;
        // Подмена effort под SupportedEfforts провайдера — ДО BuildArgs, чтобы статический
        // метод оставался чистой функцией от аргументов. Точка подмены одна — LlmProviderRegistry.
        effort = llmProviders.EffortFor(model, effort);
        var args = BuildArgs(Claude.ClaudeRuntimeSettings.HooksOffArgs(launcher),
            safeMode: !launcher.IsSandboxed, persistSessions: !withFlag, model, effort, streamInput: images is { Count: > 0 });

        // Второй путь CLI к локальному провайдеру берёт ТОТ ЖЕ счётчик, что и ходы, но без
        // ожидания: нет свободного слота — отказ, и вызывающий идёт по своей цепочке (то же
        // «не лезем в занятый движок», что и LocalActionRouter.LocalBlockedByTurn).
        using var localSlot = TryEnterLocal(model);
        // Локальные модели на паузе (slice заморожен): scope не создастся, CLI умрёт молча —
        // отказываем сразу тем же исключением, что и занятый движок: вызывающие уже умеют
        // идти по нему дальше по своей цепочке
        if (launcher.LocalModelsPaused && llmProviders.ResolveByModel(model) is { IsLocal: true } paused)
            throw new LocalEngineBusyException(paused.Key);

        var (routeEnv, poolSubKey) = ResolveEnv(model);
        // Env null = отказ вызова (подпись не может обслужить ход: нет маршрута либо
        // фоновый резервный API-ключ выключен — ResolveEnv). Процесс не стартует: пустой
        // ответ — тот же «без ответа», что в детском режиме (последний рубеж для всех
        // потребителей раннера). Раньше здесь шёл ход без подписочного env — на учётку
        // хоста, чужой квотой (обязательный пункт 2 ревью b5ef6e28).
        if (routeEnv is null)
        {
            logger?.LogInformation(
                "one-shot {Label}: подписка не может обслужить вызов (маршрут недоступен либо резервный ключ выключен для фона) — вызов не выполняется",
                label);
            return new OneShotResult("", null, 0);
        }
        var env = WithRetryCeilings(routeEnv);

        // Отсчёт простоя — от ПОПЫТКИ хода, а не от успеха (как идл-пинг): это фактическая
        // активность аккаунта, идл-пинг по нему до следующего порога не нужен.
        if (poolSubKey is not null)
            activity?.Touch(poolSubKey);

        var turnId = Guid.NewGuid().ToString("N")[..12];
        using var process = launcher.Start(new ProcessSpec
        {
            FileName = launcher.ClaudeCliCommand,
            Args = args,
            WorkingDirectory = workDir,
            Env = env,
            // Как и в ходе чата: системные ANTHROPIC_* машины не должны переопределять
            // маршрут фоновых задач (сводки, теги, память) — см. ProviderEnvKeys
            ClearEnv = llmProviders.EnvKeysToClear,
            StdioEncoding = new UTF8Encoding(false),
            TurnId = turnId,
            // Локальная модель — в slice локальных ходов (его морозит бенч, облачные живут)
            LocalModel = llmProviders.ResolveByModel(model)?.IsLocal == true,
        });

        // Чтение вывода запускаем ДО записи промпта — иначе на большом промпте
        // возможен deadlock на заполненных пайпах
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout ?? DefaultTimeout);
        var started = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            var stdoutTask = process.StandardOutput.ReadToEndAsync(cts.Token);
            var stderrTask = process.StandardError.ReadToEndAsync(cts.Token);

            var stdinText = images is { Count: > 0 } ? BuildStreamInput(prompt, images) : prompt;
            await process.StandardInput.WriteAsync(stdinText.AsMemory(), cts.Token);
            process.StandardInput.Close();

            await process.WaitForExitAsync(cts.Token);
            var stdout = await stdoutTask;
            var stderr = await stderrTask;
            started.Stop();

            if (process.ExitCode != 0)
            {
                // Причину CLI пишет не только в stderr: «Not logged in · Please run /login»
                // уходит в stdout при пустом stderr. Раньше её тут теряли, и в логах всех
                // сервисов оставалось «завершился с кодом 1:» без объяснения.
                var detail = stderr.Trim();
                if (detail.Length == 0) detail = ErrorDetail(stdout.Trim());
                // Единственный аргумент, которого может не знать более старый CLI (образ
                // песочницы живет своей жизнью) — снимаем его и повторяем вызов один раз,
                // вместо того чтобы уронить фоновую задачу
                if (withFlag && LooksLikeUnknownSessionFlag(detail))
                {
                    _flagUnsupported = true;
                    Console.Error.WriteLine(
                        "[OneShotClaudeRunner] CLI не знает --no-session-persistence — повторяю без него. " +
                        "Транскрипты one-shot снова будут копиться; лечится обновлением claude в образе песочницы");
                    // Повтор сам берёт слот — свой отпускаем (Dispose идемпотентен), иначе при
                    // потолке 1 повтор отказал бы сам себе.
                    localSlot?.Dispose();
                    return await RunCliAsync(prompt, model, timeout, ct, ownerId, effort, label, images,
                        localProject: localProject);
                }
                // Гонка заморозки: slice изоляции замёрз между проверками раннера и фактическим
                // созданием scope — systemd-run умирает не-нулёвым кодом со stderr «Cannot
                // (start | perform operation on) frozen unit». Это отказ среды, а не CLI и не
                // провайдер: преобразуем в то же типизированное исключение, что бросает и
                // LocalProcessRunner.Start (S1), — вызывающие (CheapTextRunner, S2) отличают его
                // от ошибок провайдера и не перебирают CLI-шаги.
                if (IsolationUnavailableException.IsFrozenUnitRefusal(detail))
                    throw FrozenUnitRefusal(detail);
                if (detail.Length > 500) detail = detail[..500] + "…";
                throw new InvalidOperationException(
                    $"claude завершился с кодом {process.ExitCode}: {detail}");
            }

            // Время меряем по своим часам, а не по duration_ms от CLI: пользователь ждёт
            // весь вызов вместе со стартом процесса (~5-15 с), а не только запрос к API
            var result = ParseJsonResult(
                images is { Count: > 0 } ? LastResultLine(stdout) : stdout, model, started.ElapsedMilliseconds);
            RecordSpend(result, model, ownerId, label, poolSubKey);
            return result;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Отмена пришла СНАРУЖИ (у icon/suggest это RequestAborted: фронт рвёт HTTP
            // раньше нашего лимита), а не по нашему таймауту — честно называем это в
            // сообщении, иначе «лимит 180 с, ждали 30 с» читается как ложный таймаут
            launcher.Kill(process, turnId);
            throw new LlmTimeoutException(
                $"ход отменён вызывающим после {FmtSec(started.Elapsed)} (лимит был {FmtSec(timeout ?? DefaultTimeout)})");
        }
        catch (OperationCanceledException)
        {
            // Обрыв по нашему лимиту: применённое значение и фактическая длительность —
            // в сообщение, их подхватывают логи мест (CheapTextRunner, ProjectIconGlyphService)
            launcher.Kill(process, turnId);
            throw new LlmTimeoutException(TimeoutMessage(timeout, started.Elapsed));
        }
    }

    // Слот локального движка для one-shot на локальном провайдере: null — модель не локальная
    // (или гейта нет), LocalEngineBusyException — свободного слота нет.
    private IDisposable? TryEnterLocal(string? model)
    {
        if (localGate is null || llmProviders.ResolveByModel(model) is not { IsLocal: true } provider)
            return null;
        return localGate.TryEnter(provider.Key, provider.MaxConcurrentTurns)
            ?? throw new LocalEngineBusyException(provider.Key);
    }

    // Сообщение отказа по времени: применённый лимит + сколько фактически ждали.
    // Подстрока «не ответил за отведённое время» — контракт ChangelogService.DescribeFailure.
    // internal — тестируется напрямую, без запуска процесса.
    internal static string TimeoutMessage(TimeSpan? timeout, TimeSpan elapsed)
    {
        var limit = timeout ?? DefaultTimeout;
        return $"AI не ответил за отведённое время (лимит {FmtSec(limit)}, ждали {FmtSec(elapsed)})";
    }

    // Числа — инвариантной культурой: в ru-RU «0.#» даёт запятую, и по логам место
    // отказа невозможно grep'ать стабильно (та же грабля, что ADR-008 §4.3)
    private static string FmtSec(TimeSpan value) =>
        value.TotalSeconds.ToString("0.#", System.Globalization.CultureInfo.InvariantCulture) + " с";

    // Аргументы запуска claude для one-shot. Вынесены из RunCliAsync отдельным методом,
    // чтобы состав флагов проверялся тестом без запуска процесса.
    // hooksOffArgs — готовые --settings (хуки плагинов не нужны и плодят окна консоли на
    // хосте; скиллы one-shot не зовет). Нужны и при safeMode: в песочнице флага нет, а
    // хуки отключить все равно надо.
    internal static List<string> BuildArgs(IEnumerable<string> hooksOffArgs,
        bool safeMode, bool persistSessions, string? model, string? effort, bool streamInput = false)
    {
        // Формат всегда json: usage нужен аналитике расхода на КАЖДОМ вызове. С картинками
        // вход — stream-json, а CLI требует парный stream-json на выходе (и --verbose)
        var args = streamInput
            ? new List<string> { "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose" }
            : new List<string> { "--print", "--output-format", "json" };
        args.AddRange(hooksOffArgs);
        // Явный режим прав: CLI ≥ 2.1.2xx при -p на сторонних провайдерах (env-оверрайд)
        // без явного режима стартует в auto mode (авто-одобрение). One-shot — чистая
        // генерация, режиму «default» это соответствует: не авто-одобряет и не планирует.
        // ClaudeSession передаёт --permission-mode по Info.Mode; у one-shot режима нет —
        // всегда default, поэтому флаг постоянный и входит в сигнатуру детерминированно.
        args.AddRange(["--permission-mode", ClaudeMode.Default.ToCliFlag()]);
        // Транскрипт one-shot мертв с рождения: --resume по нему никто не делает, а CLI
        // писал по файлу на вызов (замер: ~287 файлов за сутки на одном инстансе) и держал
        // их до своей плановой уборки (~30 дней). Флаг работает только вместе с --print —
        // ровно наш режим. Ходов чата это НЕ касается: там транскрипт и есть память
        // разговора, которую читает --resume. Рубильник Claude:PersistOneShotSessions
        // возвращает прежнее поведение, если CLI окажется старее флага.
        if (!persistSessions) args.Add("--no-session-persistence");
        // --safe-mode: CLI не тянет пользовательские кастомизации (~/.claude/CLAUDE.md
        // с правилами, скиллы, плагины, хуки, MCP) в системный промпт. One-shot — чистая
        // генерация текста, юзерский контекст ей не нужен, а стоил он ~половину входа
        // (замер на 2.1.207: 31.6 тыс. → 15.3 тыс. токенов обвязки), и личные правила
        // пользователя протекали в тон продуктовых текстов. CLAUDE_CONFIG_DIR так не
        // умеет (память CLI грузит мимо него), --bare ломает OAuth-авторизацию
        // (пропускает чтение кредов). Только локально: флаг появился в CLI 2.1.169,
        // песочница с npm-копией образа (UseHostCli выключен или каталога версий хоста нет) может
        // нести версию старее — там не рискуем.
        if (safeMode) args.Add("--safe-mode");
        // --strict-mcp-config без --mcp-config = ни одного MCP-сервера, в ОБЕИХ средах.
        // safe-mode MCP тоже отсекает, но его нет в песочнице: там CLI подхватил бы серверы
        // уровня пользователя из домашней папки песочницы. Это и анти-рекурсия persona_ask
        // («спросить третью персону» изнутри), и закрытие инъекции через чужие инструменты.
        args.Add("--strict-mcp-config");
        // Инструменты жестко выключены. Это контракт (пустая temp-cwd и раньше
        // подразумевала «без файлов», но не мешала Read по абсолютному пути) и защита
        // от инъекции в промпт — в т.ч. когда вызов сделан от имени изолированного
        // пользователя, а процесс работает на хосте. Skill дополнительно отключает
        // инжекцию каталога скиллов в системный промпт (~3 тыс. токенов), когда
        // safe-mode недоступен (песочница).
        args.Add("--disallowedTools");
        // MultiEdit тут был до CLI 2.1.x: инструмент убрали без прямой замены (он батчил
        // несколько правок одного файла в одно одобрение; теперь это просто отдельные вызовы
        // Edit), а новый CLI ВАЛИДИРУЕТ имена и падает с кодом 1 на неизвестном правиле, роняя
        // весь one-shot. Не возвращать несуществующие имена — список сверять с набором CLI.
        args.Add("Bash,Read,Write,Edit,NotebookEdit,Glob,Grep,WebFetch,WebSearch,Task,Agent,KillShell,BashOutput,Skill");
        if (!string.IsNullOrWhiteSpace(model))
        {
            args.Add("--model");
            // Модель уже финальна: резолв окна [1m] по способности пула делает вызывающий
            // (RunCliAsync), BuildArgs только подставляет её как есть.
            args.Add(model!);
        }
        if (!string.IsNullOrWhiteSpace(effort))
        {
            args.Add("--effort");
            args.Add(effort);
        }
        return args;
    }

    // Одно user-сообщение stream-json: текст + image-блоки base64 (образец — ClaudeSession).
    // Заканчивается переводом строки: CLI читает вход построчно.
    internal static string BuildStreamInput(string prompt, IReadOnlyList<ImageLabelInput> images)
    {
        var blocks = new List<object> { new { type = "text", text = prompt } };
        foreach (var img in images)
            blocks.Add(new
            {
                type = "image",
                source = new { type = "base64", media_type = img.ContentType, data = Convert.ToBase64String(img.Bytes) },
            });
        return JsonSerializer.Serialize(new
        {
            type = "user",
            message = new { role = "user", content = blocks },
        }) + "\n";
    }

    // Из потока stream-json нужна последняя строка type=result: в ней тот же { result, usage, … },
    // что отдаёт --output-format json. Нет такой строки — отдаём вывод как есть.
    internal static string LastResultLine(string stdout)
    {
        foreach (var line in stdout.Split('\n').Reverse())
        {
            var t = line.Trim();
            if (t.Length == 0 || t[0] != '{') continue;
            try
            {
                using var doc = JsonDocument.Parse(t);
                if (doc.RootElement.TryGetProperty("type", out var ty) && ty.GetString() == "result") return t;
            }
            catch (JsonException) { }
        }
        return stdout;
    }

    // Запись расхода one-shot вызова в аналитику. Источник — one-shot; модель ":free"
    // (агрегатор через CLI) выделяется источником free. Ошибка записи вызов не роняет.
    // poolSubKey — ключ аккаунта пула подписок, которым реально ходили (см. RunCliAsync);
    // null — сторонний провайдер ИЛИ пул пуст/недоступен, тогда провайдер — как раньше.
    // internal — тестируется напрямую с готовым OneShotResult, без запуска процесса.
    internal void RecordSpend(OneShotResult result, string? model, string? ownerId, string? label, string? poolSubKey)
    {
        if (spend is null)
        {
            if (Interlocked.Exchange(ref _spendNullWarned, 1) == 0)
                logger?.LogWarning("spend: коллектор недоступен, запись расхода one-shot claude пропущена");
            return;
        }
        if (result.Usage is not { } u) return;
        try
        {
            // Как и у живого чата (SessionManager.RecordTurnSpend по Session.Provider):
            // аналитика должна знать, КАКОЙ аккаунт подписки потратил токены, а не всегда "claude".
            var provider = SpendSources.NormalizeProvider(poolSubKey ?? llmProviders.ProviderKey(model));
            var usedModel = llmProviders.ResolveModelOrDefault(u.Model ?? model, provider);
            // Локальный провайдер (IsLocal) — свой движок без подписки: его one-shot тоже бесплатный
            var isLocal = llmProviders.GetByKey(provider)?.IsLocal == true;
            spend.Record(new SpendRecord
            {
                OwnerId = ownerId ?? "",
                Provider = provider,
                Model = usedModel,
                Source = SpendSources.IsFree(provider, usedModel, isLocal)
                    ? SpendSources.Free : SpendSources.OneShot,
                InputTokens = u.InputTokens,
                OutputTokens = u.OutputTokens,
                CacheReadTokens = u.CacheReadTokens,
                CacheCreationTokens = u.CacheCreationTokens,
                CostUsd = u.CostUsd,
                DurationMs = result.DurationMs,
                Label = label,
            });
        }
        catch { /* аналитика не должна ронять генерацию */ }
    }

    // Причина ошибки лежит в поле result json-ответа, а не голым текстом —
    // достаём её, чтобы в логи и degraded-подпись не уезжала простыня JSON
    private static string ErrorDetail(string stdout)
    {
        if (stdout.Length == 0) return stdout;
        try
        {
            var root = JsonDocument.Parse(stdout).RootElement;
            var text = root.TryGetProperty("result", out var r) ? r.GetString() : null;
            return string.IsNullOrWhiteSpace(text) ? stdout : text!;
        }
        catch { return stdout; }
    }

    // Ответ CLI в json: { result, total_cost_usd, modelUsage: { "<model>": {…} }, usage: {…} }.
    // Метрики берём из modelUsage — это агрегат по всем итерациям ответа, тогда как usage
    // описывает только последнюю (на длинных ответах расходятся в разы).
    private OneShotResult ParseJsonResult(string stdout, string? model, long durationMs)
    {
        try
        {
            var root = JsonDocument.Parse(stdout).RootElement;
            var text = (root.TryGetProperty("result", out var r) ? r.GetString() : null) ?? "";

            long input = 0, cacheCreate = 0, cacheRead = 0, output = 0;
            double? cliCost = null;
            string? usedModel = null;

            if (root.TryGetProperty("modelUsage", out var mu) && mu.ValueKind == JsonValueKind.Object)
            {
                foreach (var m in mu.EnumerateObject())
                {
                    usedModel ??= m.Name;
                    input += Num(m.Value, "inputTokens");
                    cacheCreate += Num(m.Value, "cacheCreationInputTokens");
                    cacheRead += Num(m.Value, "cacheReadInputTokens");
                    output += Num(m.Value, "outputTokens");
                }
            }
            else if (root.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
            {
                input = Num(u, "input_tokens");
                cacheCreate = Num(u, "cache_creation_input_tokens");
                cacheRead = Num(u, "cache_read_input_tokens");
                output = Num(u, "output_tokens");
            }

            if (root.TryGetProperty("total_cost_usd", out var c) && c.TryGetDouble(out var cost))
                cliCost = cost;

            // На стороннем эндпоинте CLI считает стоимость по ценам Anthropic — пересчитываем
            // по ценам конфига (та же логика, что у ходов сессии). Для родного Claude
            // ComputeCost возвращает null, и остаётся оценка CLI.
            var usage = new Protocol.UsageInfo((int)input, (int)output, (int)cacheRead, (int)cacheCreate);
            var finalCost = llmProviders.ComputeCost(model, usage) ?? cliCost;

            return new OneShotResult(text.Trim(),
                new OneShotUsage(input, cacheCreate, cacheRead, output, finalCost, usedModel ?? model),
                durationMs);
        }
        catch
        {
            // Формат ответа не распознан — отдаём как есть, без метрик: генерация важнее цифр
            return new OneShotResult(stdout.Trim(), null, durationMs);
        }
    }

    private static long Num(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var v) && v.TryGetInt64(out var n) ? n : 0;
}
