using System.Text.Json;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;

namespace ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;

// =================================================================================================
// Запуск и адресация OpenCode харнесса «opencode-claude-agent» (OC-ISO, шаг OC-2B;
// эпик 25d6beae, задача c22442db). Четвёртый ключ харнесса: OpenCode V2 (наружный контейнер)
// исполляет ход неизменённым Claude Code (внутренний контейнер) через пару с заглушкой.
// Запуск — ТОЛЬКО через шов ISplitHostLauncher (менеджер пары, OC-2A0): запасного старта на
// хосте у пилота нет, фолбэка нет, прямых запусков пути нет (инвариант OC-2B).
//
// Отличие от пилота H4A (OpenCode/OpenCodeProcess.cs): там `opencode serve` поднимается
// процессом на хосте через IProcessLauncher, а здесь парой контейнеров владеет менеджер пары, и
// сервер OpenCode живёт внутри наружного контейнера (--network none, портов нет). Адрес API
// подаётся проводкой стенда (ApiBaseUrl; физическая достижимость — зона стенда OC-2D).
// HTTP-клиент H4A (OpenCodeProcess с ApiBaseUrlOverride) переиспользуется КАК ЕСТЬ: события
// (OpenCodeEvents), контрольная плоскость (OpenCodeControl) и восстановление (OpenCodeRecovery)
// не переписываются (карточка: файлы H4A в master есть, переиспользуются без правок).
//
// Конфиг пишет СЕРВЕР (У10): провайдер «claude-agent» (нативная интеграция Claude Code через
// OPENCODE_CLAUDE_PATH — заглушку пары /opt/launch), секция settings.* ОТСУТСТВУЕТ (У1:
// настройки не доставляются через argv/конфиг), секретов нет. Builders ниже — серверный
// артефакт формы; физическую доставку (маунт OpencodeConfigDir, окружение наружного
// контейнера) выполняет менеджер пары/стенд (OC-2C/OC-2D).
//
// Токен хода (c3): ServerTurnGateway.Start живёт РОВНО жизнь пары (TurnTokenLifetime.Process),
// отзыв — на каждом выходе (смерть, kill, сбой запуска). Токен хода НИКОГДА не кладётся в
// запрос к шву: окружение внутреннего Claude собирается с нуля allow-list'ом SplitLaunchPolicy
// — секреты (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN), подмена
// моделей, прокси и наследуемая среда до него не доезжают по построению.
// =================================================================================================

// Ключ харнесса OC-ISO: четвёртый ключ наравне с контрактом HARNESS (claude-code/qwen-code/
// opencode-v2). В HarnessContract ключ ещё не заведён (заявка №1 OC-1D, владелец ХАРН —
// проводка OC-2C): до этого момента константа живёт здесь, адаптеры и тесты сверяются с ней
// дословно (HarnessContract.IsKnown ключ не знает — фабрика провайдинг отдельным шагом).
public static class ClaudeAgentHarness
{
    public const string Key = "opencode-claude-agent";

    // Ключ провайдера в серверном конфиге пары: «claude-agent» — нативная интеграция
    // Claude Code через OPENCODE_CLAUDE_PATH (заглушка), а не anthropic-пакет через /gw.
    public const string ProviderKey = "claude-agent";
}

// Явный отказ запуска пары/адресации (OC-2B): текст готов для человека в ленте чата,
// отказ происходит ДО отправки хода (ноль запусков — ноль остатков).
public sealed class ClaudeAgentLaunchRefusedException(string message) : InvalidOperationException(message)
{
}

// Настройки запуска пары для одной области (чат × владелец). Шов ISplitHostLauncher подаётся
// СНАРУЖИ (проводка OC-2C): в LlmSessionContext шва пары нет — запуск мимо шва невозможен.
public sealed record ClaudeAgentProcessOptions
{
    public required string OwnerId { get; init; }
    public required string ChatId { get; init; }
    // Рабочий корень чата (EffectiveRoot) — в конфиге/ключе не участвует, передаётся
    // HTTP-клиенту H4A как есть (location создаваемой сессии).
    public required string RootPath { get; init; }
    // Эффективная модель хода: --model внутреннего argv и тело создания сессии OpenCode.
    public required string Model { get; init; }
    // Шов пары контейнеров — ЕДИНСТВЕННЫЙ путь запуска (инвариант OC-2B). null → отказ
    // ДО запуска, ноль пар.
    public ISplitHostLauncher? Launcher { get; init; }
    // Шлюз LLM (/gw): токен хода живёт столько, сколько живёт пара (TurnTokenLifetime.Process).
    public ServerTurnGateway? Gateway { get; init; }
    // HTTP-адрес API OpenCode наружного контейнера (проводка стенда, OC-2D). Пустой → отказ
    // ДО запуска: адресовать нечего.
    public string? ApiBaseUrl { get; init; }
    // Унаследованное/провайдерное окружение, из которого собирается среда внутреннего Claude.
    // Проходит allow-list SplitLaunchPolicy.BuildEnv: секреты и чужие ключи отбрасываются
    // (c3) — список здесь лишь «что принесли», а не «что поедет».
    public IReadOnlyDictionary<string, string>? ServerEnv { get; init; }
    // --effort внутреннего argv (уровень из назначения маршрута; проводка — OC-2C).
    // null — флаг не ставится (эталон OC-1B §3.1 не требует его обязательности).
    public string? Effort { get; init; }
    public TimeSpan ReadyTimeout { get; init; } = TimeSpan.FromSeconds(90);
}

// Пара контейнеров сессии + адресация OpenCode: запуск через шов, токен хода на жизнь пары,
// готовность и версия (/api/info == 2.5.1), гашение и отзыв на каждом выходе. Смерть пары
// видна через DiedTask/HasDied — ход рвётся честной ошибкой, не «успех» (U12).
public sealed class ClaudeAgentProcess : IAsyncDisposable
{
    private readonly ClaudeAgentProcessOptions _options;
    // HTTP-клиент H4A как есть (Basic-пароль scope'а в заголовках; SendAsync/TryGetInfoAsync
    // внутренние — их же используют OpenCodeEvents/OpenCodeControl/OpenCodeRecovery).
    // StartAsync у него НЕ зовётся: процесс `opencode serve` здесь не поднимается — сервер
    // живёт в наружном контейнере, мы только ходим в его API.
    private readonly OpenCodeProcess _http;
    private readonly TaskCompletionSource _diedTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private ISplitHostSession? _session;
    private string? _gatewayTurnId;
    // Токен держится в памяти только для проверки c3 (секрет и токен отсутствуют в запросе
    // к шву): наружу из сборки не отдаётся, в запрос/конфиг/логи не уходит.
    private string? _turnToken;
    private int _killed;
    private volatile bool _died;

    public ClaudeAgentProcess(ClaudeAgentProcessOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrWhiteSpace(options.OwnerId) || string.IsNullOrWhiteSpace(options.ChatId))
            throw new ArgumentException("Пара контейнеров требует владельца и чат.");
        if (string.IsNullOrWhiteSpace(options.Model))
            throw new ArgumentException("Пара контейнеров требует эффективную модель хода.");
        _options = options;
        _http = new OpenCodeProcess(new OpenCodeProcessOptions
        {
            OwnerId = options.OwnerId,
            ChatId = options.ChatId,
            RootPath = options.RootPath,
            Model = options.Model,
            // Адрес API — из проводки стенда; own-порт OpenCodeProcess здесь не используется
            // (его сервер не поднимается), резерв порта безвреден.
            ApiBaseUrlOverride = options.ApiBaseUrl,
        });
    }

    // HTTP-клиент scope'а (OpenCodeProcess как есть): на него ссылаются события, контрольная
    // плоскость и восстановление H4A. internal — граница сборки, не публичный контракт.
    internal OpenCodeProcess Server => _http;

    internal string? GatewayTurnId => _gatewayTurnId;
    internal string? IssuedTurnToken => _turnToken;

    // Снимок /api/info успешной готовности (версия/адреса) — для отчёта и диагностики.
    public OpenCodeServerInfo? ServerInfo { get; private set; }

    // Смерть пары: DiedTask завершается на ЛЮБОМ выходе (естественная смерть, обрыв моста,
    // внешний kill, намеренный Stop). HasDied — только факт выхода.
    public Task DiedTask => _diedTcs.Task;
    public bool HasDied => _died;

    public async Task StartAsync(CancellationToken ct = default)
    {
        if (_session is not null)
            throw new InvalidOperationException("Пара контейнеров этой сессии уже запущена.");
        // Инвариант OC-2B: запуск ТОЛЬКО через шов. Прямого старта (процесс на хосте, docker
        // из адаптера) у пилота нет — отсутствие шва отказ ДО запуска, ноль пар.
        if (_options.Launcher is not { } launcher)
            throw new ClaudeAgentLaunchRefusedException(
                "Изоляция запуска невозможна: харнесс «" + ClaudeAgentHarness.Key + "» запускается "
                + "только швом ISplitHostLauncher (пара контейнеров сессии); запасного старта "
                + "на хосте пилоту запрещён.");
        if (_options.Gateway is not { } gateway)
            throw new ClaudeAgentLaunchRefusedException(
                "Харнесс «" + ClaudeAgentHarness.Key + "» требует шлюз LLM (/gw): токен хода "
                + "живёт жизнь пары, прямой ключ провайдера пилоту не выдаётся.");
        if (string.IsNullOrWhiteSpace(_options.ApiBaseUrl))
            throw new ClaudeAgentLaunchRefusedException(
                "Адрес API OpenCode не подан: сервер пары живёт в наружном контейнере "
                + "(--network none, портов нет) — проводка адреса это зона стенда (OC-2D).");
        // Ключ сессии «владелец/сессия» (RP-1 п.12): владелец — строгий один сегмент пути,
        // сессия — канонический UUID D-формы (формат проверяет и менеджер пары; сверка
        // здесь — отказ ДО шва, а не docker-аргументами на середине хода).
        if (_options.OwnerId.Contains('/') || _options.OwnerId.Contains('\\')
            || _options.OwnerId is "." or "..")
            throw new ClaudeAgentLaunchRefusedException(
                $"Идентификатор владельца «{_options.OwnerId}» — строгий один сегмент пути: "
                + "иначе per-owner-граница У13 не определима.");
        if (!Guid.TryParseExact(_options.ChatId, "D", out var chatGuid) || chatGuid == Guid.Empty)
            throw new ClaudeAgentLaunchRefusedException(
                $"Идентификатор чата «{_options.ChatId}» — не канонический UUID D-формы: "
                + "ключ сессии «владелец/сессия» строится из него (имена контейнеров, сокет, маунты).");

        // Флаг погашения сбрасывается НА НОВУЮ попытку (образец OpenCodeProcess.StartAsync):
        // повторный отказ второй попытки обязан отозвать выданный ею токен.
        Interlocked.Exchange(ref _killed, 0);

        // Запуск внутреннего Claude: эталонный argv OC-1B §3.1 и среда allow-list'ом.
        // Собственная сверка политики ДО шва: отказ — текстом для человека, без docker-аргументов.
        var launch = BuildLaunchRequest(_options);
        if (SplitLaunchPolicy.Check(launch) is { } refusal)
            throw new ClaudeAgentLaunchRefusedException(refusal);

        // Токен хода — РОВНО жизнь пары: старт до запуска, отзыв на любом выходе.
        // В запрос к шву токен НЕ кладётся (c3): окружение внутреннего Claude строится
        // allow-list'ом, токен хода едет отдельным контуром (проводка стенда).
        var start = gateway.Start(_options.OwnerId, _options.ChatId, _options.Model);
        if (start.Token is not { } issued)
            throw new ClaudeAgentLaunchRefusedException(
                start.FailureText ?? "Шлюз LLM не выдал ходу маршрут.");
        _turnToken = issued.Token;
        _gatewayTurnId = issued.Grant.TurnId;

        try
        {
            ISplitHostSession session;
            try
            {
                session = await launcher
                    .StartAsync(new SplitHostRequest(_options.OwnerId,
                        _options.OwnerId + "/" + _options.ChatId, launch), ct)
                    .ConfigureAwait(false);
            }
            catch (OperationCanceledException) { throw; }
            catch (SplitHostRefusedException) { throw; }
            catch (Exception ex) when (ex is not ClaudeAgentLaunchRefusedException)
            {
                throw new ClaudeAgentLaunchRefusedException(
                    $"Не удалось запустить пару контейнеров сессии: {ex.Message}");
            }
            _session = session;
            // Сторож смерти пары единственный: выход внутреннего процесса (в т.ч. обрыв моста —
            // менеджер гасит пару без резервного запуска, U12) завершает DiedTask.
            _ = WatchPairExitAsync(session);

            // Готовность и версия — ДО любой отправки: /api/info (открытая точка тега),
            // точное совпадение версии, замкнутость адресов, затем auth-проба.
            ServerInfo = await WaitForReadyAsync(ct).ConfigureAwait(false);
            await ProbeAuthAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            // Любой отказ закрывает запуск: пара гасится, токен отзывается.
            // Ноль запусков — ноль остатков.
            await StopCoreAsync("сбой запуска").ConfigureAwait(false);
            throw;
        }
    }

    private async Task WatchPairExitAsync(ISplitHostSession session)
    {
        try
        {
            await session.WaitExitAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // Выход после намеренной остановки/обрыва — штатные исходы WaitExitAsync;
            // сбой ожидания не скрываем, но факт смерти от него не зависит.
            Console.Error.WriteLine(
                $"[ClaudeAgentProcess] Ожидание выхода пары не удалось: {ex.Message}");
        }
        _died = true;
        _diedTcs.TrySetResult();
    }

    // ─── Готовность, версия, авторизация (образец WaitForReadyAsync/ProbeAuthAsync H4A) ─────

    private async Task<OpenCodeServerInfo> WaitForReadyAsync(CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(_options.ReadyTimeout);
        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                if (_died)
                    throw new ClaudeAgentLaunchRefusedException(
                        "Пара контейнеров завершилась до готовности OpenCode — запуск отклонён "
                        + "(токен хода отозван, пара погашена; повторите ход).");

                OpenCodeServerInfo? info = null;
                try
                {
                    using var poll = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token);
                    poll.CancelAfter(TimeSpan.FromSeconds(3));
                    info = await _http.TryGetInfoAsync(poll.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                { /* тайм-аут одного опроса — продолжаем */ }
                catch (Exception) { /* сервер ещё не слушает — продолжаем опрос */ }

                if (info is not null)
                {
                    // Чужая версия — отказ ДО отправки: форма событий и команд прикинута к тегу
                    // v2.5.1 (OpenCodeContract), «похожая» версия — не совместимость.
                    if (!string.Equals(info.Version, OpenCodeContract.ExpectedServerVersion, StringComparison.Ordinal))
                        throw new OpenCodeServerRefusedException(
                            $"Версия сервера OpenCode {info.Version} — пилот ожидает "
                            + $"{OpenCodeContract.ExpectedServerVersion}: чужая версия — отказ до отправки.");
                    if (info.Urls.Count == 0)
                        throw new OpenCodeServerRefusedException(
                            "Сервер OpenCode не заявил адрес — замкнутость локального адреса "
                            + "невозможно проверить, отправка отклонена.");
                    foreach (var url in info.Urls)
                        if (!OpenCodeProcess.IsLoopbackHttpUrl(url))
                            throw new OpenCodeServerRefusedException(
                                $"Сервер OpenCode заявил незамкнутый адрес {url} — пилот работает "
                                + "только через loopback, отправка отклонена.");
                    return info;
                }

                await Task.Delay(250, timeout.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new ClaudeAgentLaunchRefusedException(
                $"Сервер OpenCode пары не стал готовым за {_options.ReadyTimeout.TotalSeconds:0} с — "
                + "запуск отклонён, пара контейнеров погашена.");
        }
    }

    // Auth-проба: 401 значит, что перед нами не наш сервер (чужой пароль/адрес).
    private async Task ProbeAuthAsync(CancellationToken ct)
    {
        using var response = await _http
            .SendAsync(HttpMethod.Get, OpenCodeContract.SessionsPath, null, ct)
            .ConfigureAwait(false);
        if (response.StatusCode == System.Net.HttpStatusCode.Unauthorized)
            throw new OpenCodeServerRefusedException(
                "Сервер OpenCode пары не принял пароль scope'а — адрес может принадлежать "
                + "чужому серверу: отправка отклонена.");
        if (!response.IsSuccessStatusCode)
            throw new OpenCodeServerRefusedException(
                $"Проверка авторизации сервера OpenCode пары не прошла: HTTP {(int)response.StatusCode}.");
    }

    // ─── Гашение пары и отзыв токена ────────────────────────────────────────────────────────

    // Гасит пару и отзывает токен хода. Идемпотентно: повторные вызовы и вызовы после
    // уже вышедшей пары безвредны (не более одного Gateway.End на токен).
    public async Task StopAsync(string reason, CancellationToken ct = default)
        => await StopCoreAsync(reason, ct).ConfigureAwait(false);

    private async Task StopCoreAsync(string reason, CancellationToken ct = default)
    {
        if (Interlocked.Exchange(ref _killed, 1) == 1) return;
        var session = Interlocked.Exchange(ref _session, null);
        if (session is not null)
        {
            try
            {
                await session.StopAsync(reason, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // Гашение best-effort: менеджер пары идемпотентен, сбой не глотаем молча —
                // отзыв токена от него не зависит.
                Console.Error.WriteLine(
                    $"[ClaudeAgentProcess] остановка пары не удалась ({reason}): {ex.Message}");
            }
        }
        CleanupToken();
    }

    private void CleanupToken()
    {
        var turnId = Interlocked.Exchange(ref _gatewayTurnId, null);
        if (turnId is null) return;
        try { _options.Gateway?.End(turnId); }
        catch (Exception ex)
        {
            // Отзыв best-effort: токен умрёт по потолку жизни, но сбой не глотаем молча.
            Console.Error.WriteLine(
                $"[ClaudeAgentProcess] Отзыв токена шлюза не удался ({turnId}): {ex.Message}");
        }
    }

    public async ValueTask DisposeAsync()
    {
        await StopCoreAsync("dispose").ConfigureAwait(false);
        await _http.DisposeAsync().ConfigureAwait(false);
    }

    // ─── Builders (чистые — тестируемые без шва и сети) ─────────────────────────────────────

    // Запуск внутреннего Claude: эталонный argv OC-1B §3.1 (primary) и среда, собранная
    // с нуля allow-list'ом SplitLaunchPolicy (BuildEnv): ключи вне списка отбрасываются —
    // секреты, подмена моделей, прокси и наследуемая среда до Claude не доезжают (c3/У2).
    // CLAUDE_CONFIG_DIR — контейнерный путь профиля (/profile, внутренняя роль): политика
    // сверяет форму (один абсолютный путь, не список), привязку к маунту держит менеджер.
    // --session-id — канонический UUID нового запуска (resume — зона OC-3A, здесь его нет).
    internal static SplitLaunchRequest BuildLaunchRequest(ClaudeAgentProcessOptions options)
    {
        var args = new List<string>
        {
            "--output-format", "stream-json",
            "--verbose",
            "--input-format", "stream-json",
            "--thinking=adaptive",
            "--thinking-display=summarized",
        };
        if (!string.IsNullOrWhiteSpace(options.Effort))
            args.Add($"--effort={options.Effort}");
        args.Add($"--model={options.Model}");
        args.Add($"--session-id={Guid.NewGuid():D}");
        args.Add("--allowedTools=mcp__opencode__*");
        args.Add("--tools=");
        args.Add("--setting-sources=");
        args.Add("--strict-mcp-config");
        args.Add("--permission-mode=dontAsk");
        args.Add("--include-partial-messages");

        var inherited = new Dictionary<string, string>(StringComparer.Ordinal);
        if (options.ServerEnv is { } env)
            foreach (var (key, value) in env)
                inherited[key] = value;
        inherited[SplitLaunchPolicy.ConfigDirKey] = SplitMountPolicy.ProfileContainerPath;

        return new SplitLaunchRequest(args, ResumeSessionId: null, SplitLaunchPolicy.BuildEnv(inherited));
    }

    // Окружение наружной стороны (builder артефакта сервера): OPENCODE_CLAUDE_PATH — на
    // заглушку пары (/opt/launch): OpenCode наружного контейнера запускает движок не
    // напрямую (своего бинарника Claude у него нет и сети нет — У4), а через мост пары.
    // Секретов в окружении нет по построению (список короткий и фиксирован).
    internal static IReadOnlyDictionary<string, string> BuildOuterEnv() =>
        new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["OPENCODE_CLAUDE_PATH"] = SplitMountPolicy.StubContainerPath,
        };

    // Серверный конфиг пары (артефакт формы; физическую доставку в OpencodeConfigDir
    // делает менеджер пары/стенд — OC-2C/OC-2D): провайдер «claude-agent», секции
    // settings.* НЕТ (У1: настройки не доставляются через конфиг), секретов нет
    // (учётные данные ходa — контур токена шлюза, не конфиг).
    internal static string BuildClaudeAgentConfigJson(string model)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(model);
        var config = new Dictionary<string, object>
        {
            ["$schema"] = "https://opencode.ai/config.json",
            ["providers"] = new Dictionary<string, object>
            {
                [ClaudeAgentHarness.ProviderKey] = new Dictionary<string, object>
                {
                    ["name"] = "Claude Agent (split-lab)",
                },
            },
            ["model"] = $"{ClaudeAgentHarness.ProviderKey}/{model}",
        };
        return JsonSerializer.Serialize(config, new JsonSerializerOptions { WriteIndented = true });
    }
}