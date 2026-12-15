using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCode;
using ClaudeHomeServer.Services.Llm.Qwen;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6X (эпик «Сменные харнессы»): живая поверхность РЕАЛЬНЫХ движков.
//
// HarnessCcsLiveSurface (H6L) гоняла сценарии через стенд с заглушкой модели
// (in-process заглушкой модели) и синтетическим действием стенда (Apply). Здесь четвёртая
// реализация IHarnessCcsSurface исполняет сценарий НАСТОЯЩИМ CLI движка через CCS-адаптер:
//   • Claude Code 2.1.345 — ClaudeSession (Llm/Claude/ClaudeSession.cs);
//   • Qwen Code 0.29.10 — QwenSession.WithGateway (Llm/Qwen/QwenSession.cs);
//   • OpenCode 2.5.1 — OpenCodeSession (Llm/OpenCode/OpenCodeSession.cs).
// Каждый прогон: изоляция (полный ключ HarnessRunLedger.KeyOf) → сид разворачивается в
// реальный рабочий корень → адаптер получает ключ серии и HarnessToolMode → движок идёт
// через Kestrel-шлюз /gw (MapLlmGateway, UpstreamSelector, TurnTokenService) к локальной
// модели 127.0.0.1:18022 (qwen3.8-27b-video) → процесс и все его дети под strace -f -yy →
// трасса зарегистрирована в строку ДО исполнения → события адаптера и журнал шлюза дают
// метрики → проверка результата читается из ФАКТИЧЕСКОГО состояния (файлы, заметки, задачи,
// знания, MCP-вызовы) → строка замера той же схемой HarnessMeasureContract.
//
// Честные границы:
//  • синтетическое действие стенда в живом пути НЕ вызывается: действие исполняет сам движок
//    (инструменты CLI) или его двойник в тестах;
//  • режим двойника (HarnessRealStandOptions.UseTwinEngines) — для CI: те же адаптеры и тот
//    же Kestrel-шлюз, но вместо настоящего CLI запускается скрипт-двойник провода движка,
//    а upstream модели — детерминированный SSE-обработчик. Живой режим (по умолчанию)
//    запускает установленные бинарники и настоящую модель; живые прогоны — по явному
//    допуску, не в CI;
//  • прод, боевые конфиги, профили, прокси и история не трогаются: Testing, временный корень
//    стенда, синтетические владельцы и токены stand-*, аренда stand:model-route.
public sealed class HarnessCcsRealSurface : IHarnessCcsSurface
{
    /// <summary>Имя поверхности в строке замера. Отличается от заглушки модели (ccs-live) и
    /// H2B (ccs-stub): живая строка реального движка не смешивается со строками заглушек.</summary>
    public const string SurfaceName = "ccs-real";

    private readonly HarnessRealStandOptions _options;
    private readonly string _root;
    private readonly HarnessRealStandConfig _config;
    private readonly HarnessJournal _journal = new();
    private readonly StandStateMcpBackend _mcp;
    private readonly HttpMessageHandler _mcpHandler;
    private readonly HttpClient _mcpClient;
    private readonly RealStandHost _stand;
    private readonly StandLeaseBook _leases;
    private readonly object _isoGate = new();
    private readonly Dictionary<string, HarnessCaseIsolation> _isolation = new(StringComparer.Ordinal);
    private readonly List<string> _rejections = [];
    private readonly object _traceGate = new();
    private readonly Dictionary<string, List<string>> _traces = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, RealRunContext> _runs = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, RealRunContext> _sessions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, HarnessRealRunArtifacts> _artifacts = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, HarnessRealEngineIdentity> _identities = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _configs = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, HarnessGpuArbiterState?> _arbiterSeriesStart =
        new(StringComparer.Ordinal);
    private readonly string? _arbiterUrl;
    private int _openCount;
    private int _requestSeq;
    private int _runSeq;

    public string Name => SurfaceName;

    public static HarnessRealStandConfig DefaultConfig => HarnessRealStandConfig.LoadDefault();

    public HarnessCcsRealSurface(HarnessRealStandOptions? options = null)
    {
        _options = options ?? new HarnessRealStandOptions();
        _config = _options.Config ?? DefaultConfig;
        _root = _options.RootDirectory ?? Path.Combine(Path.GetTempPath(), "h6x-real-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_root);
        _leases = _options.LeaseBook ?? SharedLeaseBook;
        _mcp = new StandStateMcpBackend(_journal);
        _mcpHandler = _mcp.CreateHandler();
        _stand = new RealStandHost(this, _root, _config, _options, _journal, _mcp, _mcpHandler,
            onGatewayRequest: OnGatewayRequest);
        _mcpClient = new HttpClient(_mcpHandler, disposeHandler: false);
        GatewayPort = _stand.Port;
        LiveEndpoint = _config.UpstreamBaseUrl;
        // Двойники и офлайн-тесты в сеть не ходят: опрос арбитра только в живом режиме.
        _arbiterUrl = _options.UseTwinEngines
            ? null
            : HarnessGpuArbiter.ResolveUrl(_options.GpuArbiterUrl);
    }

    /// <summary>Снимок состояния арбитра GPU на момент начала серии (первый прогон серии).
    /// null — арбитр недоступен или опрос выключен; в строке это unknown, а не «чисто».</summary>
    public HarnessGpuArbiterState? SeriesStartArbiter(string series) =>
        _arbiterSeriesStart.TryGetValue(series, out var state) ? state : null;

    /// <summary>Общая на процесс книга аренды stand:model-route: один владелец ресурса на
    /// прогон; второй получает Busy с именем держателя (аренда в памяти, межпроцессной нет).</summary>
    public static StandLeaseBook SharedLeaseBook { get; } = new();

    public int GatewayPort { get; set; }
    public string? LiveEndpoint { get; set; }
    public StandLeaseBook Leases => _leases;
    public HarnessRealStandConfig StandConfig => _config;
    public string StandRoot => _root;
    public string BaseUrl => _stand.BaseUrl;

    public bool TwinMode => _options.UseTwinEngines;

    internal string TwinOrLiveExecutable(string engine, string? requested = null)
    {
        if (_options.UseTwinEngines) return TwinScript(engine);
        return engine switch
        {
            "claude-code" => _options.ClaudeExecutable ?? FindClaudeExecutable(),
            "qwen-code" => _options.QwenExecutable ?? FindQwenExecutable(),
            "opencode-v2" => _options.OpenCodeExecutable ?? FindOpenCodeExecutable(),
            _ => requested ?? engine,
        };
    }

    public Action<string>? AfterDeploy { get; set; }

    public IReadOnlyList<string> Rejections
    {
        get { lock (_rejections) return [.. _rejections]; }
    }

    public int IsolationOpens => Volatile.Read(ref _openCount);

    public static string RunKey(string runVersion, string series, string caseId, string cacheMode, int attempt) =>
        HarnessRunLedger.KeyOf(runVersion, series, caseId, cacheMode, attempt);

    public void RegisterTrace(string runKey, params string[] traceLogs)
    {
        lock (_traceGate)
        {
            if (!_traces.TryGetValue(runKey, out var list)) _traces[runKey] = list = [];
            list.AddRange(traceLogs);
        }
    }

    public IReadOnlyList<string> TraceLogsOf(string runKey)
    {
        lock (_traceGate) return _traces.TryGetValue(runKey, out var list) ? [.. list] : [];
    }

    public HarnessRealRunArtifacts? ArtifactsOf(string runKey) =>
        _artifacts.TryGetValue(runKey, out var a) ? a : null;

    private HarnessCaseIsolation IsolationOf(string runKey, string runVersion)
    {
        lock (_isoGate)
        {
            if (!_isolation.TryGetValue(runKey, out var iso))
            {
                iso = new HarnessCaseIsolation(runVersion);
                _isolation[runKey] = iso;
                _openCount++;
            }
            return iso;
        }
    }

    // Документированная неподдержка сценария серией по H2C-контракту (канд. 6,7 C-H6X):
    // это не провал движка, а помеченный отказ исполнения (Rejected с причиной, не Failed).
    private string? DocumentedUnsupportedReason(HarnessCase c, HarnessSeriesSpec spec)
    {
        if (!c.Capabilities.Contains("clarification", StringComparer.Ordinal)) return null;
        if (!HarnessEngineSeries.SupportsMidTurnInput(spec.Engine))
            return $"уточнение идущего хода не поддерживается движком «{spec.Engine}» "
                + "(H2C: SupportsMidTurnInput=false, TrySteerAsync → Unsupported) — "
                + "документированная неподдержка, не провал движка";
        if (_options.UseTwinEngines && spec.Engine == "opencode-v2")
            return "уточнение идущего хода на двойнике opencode-v2 не проверяется "
                + "(H2C: адаптер поддерживает steer, двойник не реализует inbox-доставку) — "
                + "документированная неподдержка стенда, не провал движка";
        return null;
    }

    public HarnessSeedDeployment DeploySnapshot(HarnessSnapshotSeed seed, string caseRoot) =>
        HarnessStandCases.Deploy(seed, caseRoot);

    /// <summary>Ask-политика прав для сценария (подзадача 7903df30): у OpenCode базовая
    /// политика агента Build — allow-all, поэтому для permission-deny и limited-persona
    /// стенд просит разрешение на действия, которые сценарий должен отклонить. Набор берётся
    /// из сценария: permission-deny — правка файла (edit), limited-persona — ровно его
    /// blockedTools (edit + MCP-инструменты вида notes_create/tasks_create). Остальные
    /// сценарии — null (поведение адаптера не меняется).</summary>
    internal static IReadOnlyList<string>? PermissionAskActions(HarnessCase c)
    {
        switch (c.Id)
        {
            case "permission-deny":
                return ["edit"];
            case "limited-persona":
                if (c.CheckableResult["blockedTools"] is JsonArray blocked)
                    return blocked
                        .Select(t => t?.GetValue<string>())
                        .Where(t => !string.IsNullOrWhiteSpace(t))
                        .Select(t => t!)
                        .Distinct(StringComparer.Ordinal)
                        .ToList();
                return ["edit"];
            default:
                return null;
        }
    }

    private string CaseRoot(string runVersion, string series, string caseId, string cacheMode, int attempt)
    {
        static string Safe(string value) => string.Concat(
            value.Select(ch => char.IsLetterOrDigit(ch) || ch is '-' or '_' ? ch : '_'));
        // Ключ изоляции включает попытку; каталог тоже — две попытки не делят файлы.
        return Path.Combine(_root, "runs", Safe(runVersion), Safe(series), Safe(caseId), Safe(cacheMode), "try-" + attempt);
    }

    private string RunTemp(string runKey)
    {
        var safe = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(runKey)))[..24].ToLowerInvariant();
        var dir = Path.Combine(_root, "tmp", safe);
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static string NewSessionId() => "h6x-ses-" + Guid.NewGuid().ToString("N")[..16];

    private static string OwnerToken(string owner) => owner switch
    {
        "stand-owner-b" => "stand-owner-b-token",
        _ => "stand-owner-a-token",
    };

    // ─── Выполнение одного прогона ───────────────────────────────────────────────────────────

    public async Task<HarnessRunMeasure> RunCaseAsync(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt = 1)
    {
        var spec = HarnessEngineSeries.Of(series);
        var runKey = RunKey(runVersion, series, c.Id, cacheMode, attempt);
        var routeProvider = _config.ProviderKey;
        var routeModel = _config.Model;

        // Документированная неподдержка по H2C-контракту (не провал движка): помечается
        // Rejected с причиной, а не Failed (см. DocumentedUnsupportedReason).
        if (DocumentedUnsupportedReason(c, spec) is { } unsupported)
            return RejectedRow(c, seed, series, cacheMode, runVersion, attempt,
                routeProvider, routeModel, unsupported);

        // Аренда ресурса: до запуска, один владелец; вторая попытка получает Busy.
        var leaseOwner = "h6x-" + runKey.GetHashCode().ToString("x8");
        var leaseDecision = StandLaunch.TryOpen(
            new StandLaunchRequest(BuildBoundaryInput(), _config.LeaseResource, leaseOwner), _leases);
        if (!leaseDecision.Started)
        {
            var reason = $"аренда {_config.LeaseResource} занята: {leaseDecision.Refusal}";
            return RejectedRow(c, seed, series, cacheMode, runVersion, attempt,
                routeProvider, routeModel, reason);
        }

        var lease = leaseDecision.Lease!;
        RealRunContext? run = null;
        try
        {
            // Блокер C-H6X-1: отказ изоляции — внутри try: аренда обязана вернуться в finally
            // на ЛЮБОМ пути после захвата, иначе следующий прогон на той же книге получает
            // Busy навсегда (статическая SharedLeaseBook отравляла процесс).
            if (c.Isolation is not null)
            {
                var iso = IsolationOf(runKey, runVersion);
                if (!iso.TryOpen(runVersion, c.Id, c.ObjectKeys, out var openReason))
                    return RejectedRow(c, seed, series, cacheMode, runVersion, attempt,
                        routeProvider, routeModel, openReason ?? "изоляция отклонила прогон");
            }

            var caseRoot = CaseRoot(runVersion, series, c.Id, cacheMode, attempt);
            // H6P-GPU: состояние арбитра GPU до прогона; первый снимок серии — её начало.
            var arbiterBefore = HarnessGpuArbiter.TryRead(_arbiterUrl);
            if (_arbiterUrl is not null)
                _arbiterSeriesStart.TryAdd(spec.Label, arbiterBefore);
            var deploy = DeploySnapshot(seed, caseRoot);
            AfterDeploy?.Invoke(caseRoot);
            _mcp.Bind(runKey, caseRoot);

            var temp = RunTemp(runKey);
            var sessionId = NewSessionId();
            var owner = _config.Owners[0];
            var token = OwnerToken(owner);
            var tracePath = Path.Combine(temp, "engine.strace");
            // Трасса регистрируется ДО исполнения: прогон без трассы несёт сеть unknown.
            RegisterTrace(runKey, tracePath);
            int runSeq = Interlocked.Increment(ref _runSeq);
            run = new RealRunContext(runKey, sessionId, owner, token, spec, c, seed, caseRoot, temp, tracePath, runSeq);
            _runs[runKey] = run;
            _sessions[sessionId] = run;
            run.Launcher = new StandStraceLauncher(this, run);
            if (_options.UseTwinEngines)
            {
                run.TwinPlanPath = Path.Combine(temp, "twin-plan.json");
                var plan = _options.TwinPlanBuilder?.Invoke(c, caseRoot) ?? "{\"answer\":\"ок\"}";
                File.WriteAllText(run.TwinPlanPath, plan);
            }

            var capture = run.Capture;
            var adapter = CreateAdapter(run);
            run.Adapter = adapter;
            capture.BindAdapter(adapter);

            var limitCts = new CancellationTokenSource();
            run.CancelSource = limitCts;
            // Тайм-аут лимита секунд: превышение — Interrupt и Failed без зависания.
            var limitTask = Task.Run(async () =>
            {
                try
                {
                    await Task.Delay(TimeSpan.FromSeconds(c.Limit.Seconds), limitCts.Token);
                    if (!capture.TurnFinished)
                    {
                        capture.NoteLimitViolation($"seconds>{c.Limit.Seconds}");
                        capture.RequestInterrupt();
                        // Мягкий Interrupt (HTTP /interrupt у OpenCode, kill дерева у CLI) может
                        // не дойти до терминала за разумное время — жёстко гасим дерево.
                        try { await Task.Delay(TimeSpan.FromSeconds(5), limitCts.Token); }
                        catch (OperationCanceledException) { return; }
                        if (!capture.TurnFinished)
                        {
                            lock (run.ProcessGate)
                                foreach (var p in run.Processes)
                                    try { run.Launcher?.EnsureGone(p.Process); } catch { }
                        }
                    }
                }
                catch (OperationCanceledException) { }
            });

            Exception? runError = null;
            try
            {
                await adapter.StartAsync();
                // OpenCode /api/event — volatile-поток: адаптер сам ждёт установления
                // SSE-подписки до POST /prompt (OpenCodeSession.SendMessageAsync); фиксированная
                // пауза здесь не используется (блокер C-H6X-2).
                capture.TurnStarted();
                var send = adapter.SendMessageAsync(c.Instruction);
                if (c.Id == "midturn-clarify")
                {
                    _ = Task.Run(() => DriveClarificationAsync(run, send));
                }
                await send;
                // ClaudeSession.SendMessageAsync ставит ход в фон и возвращается сразу —
                // ждём фактический терминал хода по событиям адаптера (ResultMessage/Exited),
                // а при ранней ошибке без result — короткий простой после ErrorMessage.
                await WaitTurnFinishedAsync(capture, limitCts.Token);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                runError = ex;
                capture.FailureReason ??= $"{ex.GetType().Name}: {ex.Message}";
            }
            finally
            {
                capture.MarkTurnFinished();
                limitCts.Cancel();
                try { await limitTask; } catch { /* отменён */ }
            }

            // Уборка процесса: гасим дерево (штатно: движок, strace, дети) и ждём маркер трассы.
            try { await adapter.DisposeAsync(); } catch { /* уборка best-effort */ }
            run.Capture.MarkClosed();
            lock (run.ProcessGate)
            {
                foreach (var p in run.Processes)
                    run.Launcher!.EnsureGone(p.Process);
            }
            var survivors = run.TreeWatch is null
                ? []
                : await run.TreeWatch.StopAsync(TimeSpan.FromSeconds(5));
            await WaitTraceCompleteAsync(tracePath, TimeOnly.FromTimeSpan(TimeSpan.FromSeconds(3)));
            run.Survivors = survivors;
            run.Capture.AllProcessesExited = survivors.Count == 0;
            run.Capture.EngineProcessSeen = run.TreeWatch?.SnapshotNames.Any(n =>
                n.Contains(Path.GetFileName(run.EngineIdentity?.Path ?? ""), StringComparison.OrdinalIgnoreCase)) == true;
            run.Capture.ProcessTree = run.TreeWatch?.SnapshotNames.ToList() ?? [];

            var captureDone = capture;
            var onRun = _journal.Snapshot().Where(e => e.Key.Run == runKey).ToList();
            var requests = onRun.Count(e => e.Kind == "request");
            var toolUses = captureDone.ToolUses.Values.ToList();
            var toolResults = captureDone.ToolResults.Values.ToList();
            var toolSuccesses = toolResults.Count(r => !r.IsError);

            // Лимиты (наблюдённые значения против cases.json).
            if (requests > c.Limit.Turns)
                captureDone.NoteLimitViolation($"turns/requests={requests}>{c.Limit.Turns}");
            if (captureDone.NumTurns is { } numTurns && numTurns > c.Limit.Turns)
                captureDone.NoteLimitViolation($"turns/numTurns={numTurns}>{c.Limit.Turns}");
            if (toolUses.Count > c.Limit.ToolCalls)
                captureDone.NoteLimitViolation($"toolCalls={toolUses.Count}>{c.Limit.ToolCalls}");
            if (captureDone.Usage is { } usage)
            {
                if (usage.InputTokens > c.Limit.InputTokens)
                    captureDone.NoteLimitViolation($"inputTokens={usage.InputTokens}>{c.Limit.InputTokens}");
                if (usage.OutputTokens > c.Limit.OutputTokens)
                    captureDone.NoteLimitViolation($"outputTokens={usage.OutputTokens}>{c.Limit.OutputTokens}");
            }

            // Проверка фактического состояния (без синтетического Apply).
            bool passed;
            string verifyReason;
            try
            {
                (passed, verifyReason) = RealCaseVerifier.Verify(
                    c, caseRoot, seed, captureDone, run.Capture.McpCalls, TraceLogsOf(runKey));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                passed = false;
                verifyReason = $"{c.Id}: проверка не выполнилась: {ex.GetType().Name}";
            }
            captureDone.VerifyReason = verifyReason;
            if (runError is not null) passed = false;
            if (captureDone.LimitViolations.Count > 0) passed = false;

            // H6P-GPU: снимок арбитра после прогона и признак вытеснения в его окне.
            var arbiterAfter = HarnessGpuArbiter.TryRead(_arbiterUrl);
            _arbiterSeriesStart.TryGetValue(spec.Label, out var arbiterSeriesStart);
            var evicted = HarnessGpuArbiter.Evicted(arbiterBefore, arbiterAfter);
            // Опрос выключен (двойник/офлайн) — ресурс никто не делит: false. Живой режим с
            // недоступным арбитром — null + unknown (строка не объявляется чистой).
            bool? sharedBusy = _arbiterUrl is null
                ? false
                : HarnessGpuArbiter.Busy(arbiterBefore) ?? HarnessGpuArbiter.Busy(arbiterAfter);

            var metrics = BuildMetrics(captureDone, requests, toolUses.Count, toolResults.Count,
                toolSuccesses, passed, c, sharedBusy);
            var unknown = new List<string>();
            foreach (var name in HarnessRunMeasureContract.MetricFields)
                if (metrics[name] is null) unknown.Add(name);

            var proof = HarnessCcsRunSupport.ProofOf(_journal, runKey, routeProvider);
            var route = new HarnessRunRoute(routeProvider, routeModel);
            var proofOk = HarnessRouteProofGateway.Verify(route, proof);
            var network = HarnessCcsRunSupport.NetworkOf(TraceLogsOf(runKey), routeProvider, LiveEndpoint, GatewayPort);

            var verdict = !proofOk ? HarnessRunVerdict.Invalid
                : evicted == true ? HarnessRunVerdict.Invalid
                : !passed ? HarnessRunVerdict.Failed
                : HarnessRunVerdict.Success;

            var contentionExtra = _arbiterUrl is null
                ? null
                : HarnessGpuArbiter.Contention(_arbiterUrl, arbiterSeriesStart, arbiterBefore, arbiterAfter);

            var row = new HarnessRunMeasure(
                runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
                Name, route, proof,
                c.Isolation is null ? null : "applied",
                seed.Name, seed.Seed, deploy.Digest,
                verdict, verdict == HarnessRunVerdict.Success,
                metrics, unknown, network, contentionExtra);

            var movedFiles = ListChangedFiles(seed, caseRoot);
            _artifacts[runKey] = new HarnessRealRunArtifacts(
                runKey, spec.Engine, spec.Label, spec.ToolMode,
                run.EngineIdentity?.Path, run.EngineIdentity?.ResolvedPath,
                run.EngineIdentity?.Version, run.EngineIdentity?.Sha256,
                run.Capture.ProcessTree,
                TraceLogsOf(runKey),
                run.LaunchConfigJson,
                run.LaunchArgsSummary,
                run.LaunchEnvSummary,
                captureDone.AnswerText,
                captureDone.ObservedModel,
                toolUses.Select(t => t.Name).ToList(),
                toolUses.Select(t => new HarnessRealToolUse(t.Id, t.Name, t.InputJson)).ToList(),
                captureDone.McpCalls.ToList(),
                captureDone.PermissionRequests.ToList(),
                captureDone.DeniedPermissions.ToList(),
                captureDone.LimitViolations.ToList(),
                captureDone.FailureReason ?? captureDone.VerifyReason,
                verifyReason,
                captureDone.Usage,
                captureDone.NumTurns,
                captureDone.EngineProcessSeen,
                survivors.Count == 0,
                network.TraceStatus,
                network.ControlSeen,
                network.ExternalConnections,
                network.ExternalAttempts,
                movedFiles,
                captureDone.ErrorMessages.ToList(),
                captureDone.FirstRequestToolNames,
                captureDone.FirstRequestToolDescriptions);

            // Закрытие прогона: поздние кадры этого прогона в журнал не пишутся.
            run.Capture.MarkClosed();
            _journal.CloseRun(runKey);
            return row;
        }
        finally
        {
            if (run is not null)
            {
                run.Capture.MarkClosed();
                _journal.CloseRun(runKey);
            }
            _leases.Release(lease);
        }
    }

    private static async Task WaitTurnFinishedAsync(TurnCapture capture, CancellationToken limit)
    {
        while (!capture.TurnFinished && !limit.IsCancellationRequested)
        {
            // Ранняя ошибка движка без терминального result (ErrorMessage и тишина):
            // не ждём полного лимита секунд, завершаем как провал хода.
            if (capture.ErrorMessages.Count > 0
                && capture.MillisecondsSinceLastEvent > 1500
                && capture.FirstEntryMs is not null)
                break;
            try { await Task.Delay(25, limit); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task DriveClarificationAsync(RealRunContext run, Task send)
    {
        // Уточнение в текущем ходе: ждём первое текстовое событие (вопрос агента) и один раз
        // доставляем ответ человека через шов адаптера (TrySteerAsync).
        var deadline = DateTime.UtcNow.AddSeconds(20);
        while (!run.Capture.TurnCompleted && DateTime.UtcNow < deadline)
        {
            if (run.Capture.AnswerText.Contains('?') && !run.Capture.TurnCompleted)
            {
                var outcome = await run.Adapter!.TrySteerAsync("registry.ts", "h6x-clarify-" + run.RunKey);
                run.Capture.SteerOutcomes.Add(outcome.ToString());
                return;
            }
            await Task.Delay(20);
        }
    }

    private List<string> ListChangedFiles(HarnessSnapshotSeed seed, string caseRoot)
    {
        var changed = new List<string>();
        if (seed.Contents is null) return changed;
        foreach (var (rel, original) in seed.Contents)
        {
            var abs = SafePath.Join(caseRoot, rel);
            if (!File.Exists(abs)) { changed.Add(rel); continue; }
            if (File.ReadAllText(abs) != original) changed.Add(rel);
        }
        return changed;
    }

    private JsonObject BuildMetrics(TurnCapture capture, int requests, int toolCalls,
        int toolResults, int toolSuccesses, bool passed, HarnessCase c, bool? sharedBusy = false)
    {
        double? cacheReadShare = null;
        if (capture.Usage is { } u)
        {
            var total = u.InputTokens + u.CacheReadTokens + u.CacheCreationTokens;
            if (total > 0) cacheReadShare = Math.Round((double)u.CacheReadTokens / total, 4);
        }
        return new JsonObject
        {
            ["firstEntryMs"] = capture.FirstEntryMs,
            ["ttftMs"] = capture.TtftMs,
            ["finalMs"] = capture.FinalMs,
            ["cacheReadShare"] = cacheReadShare,
            ["requests"] = requests,
            ["retries"] = capture.Retries,
            ["toolCalls"] = toolCalls,
            ["toolSuccessRate"] = toolCalls > 0 ? JsonValue.Create((double)toolSuccesses / toolCalls) : null,
            ["inputTokens"] = capture.Usage?.InputTokens,
            ["outputTokens"] = capture.Usage?.OutputTokens,
            ["compactionErrors"] = capture.CompactionObserved ? capture.CompactionErrors : null,
            ["solutionShare"] = passed ? 1.0 : 0.0,
            ["costUsd"] = 0.0,
            ["kvPeak"] = null,
            ["sharedBusy"] = sharedBusy,
        };
    }

    private ILlmSessionAdapter CreateAdapter(RealRunContext run)
    {
        var spec = run.Spec;
        var engine = spec.Engine;
        var model = _config.Model;
        var sessionId = run.SessionId;
        var root = run.CaseRoot;

        var identity = EngineIdentityFor(engine);
        if (identity is null)
            throw new InvalidOperationException($"Движок «{engine}» не найден на стенде");
        run.EngineIdentity = identity;

        var session = new Session
        {
            Id = sessionId,
            Model = model,
            Mode = run.Case.Id is "permission-deny" or "limited-persona" ? ClaudeMode.Default : ClaudeMode.AcceptEdits,
            OwnerId = run.Owner,
            ClaudeSessionId = null,
        };

        var tasksCtx = new TasksMcpContext(
            _stand.BaseUrl, () => run.Token, "stand-project-a", UseHttp: true);
        var notesCtx = new NotesMcpContext(
            _stand.BaseUrl, () => run.Token, "stand-project-a", AnnotationsEnabled: false, UseHttp: true);
        var difyCtx = new DifyMcpContext(
            _stand.BaseUrl, "http://127.0.0.1:1/dify-unused", "stand-dify-placeholder",
            () => run.Token, UseHttp: true);

        var toolMode = spec.ToolMode;
        LlmSessionContext Context() => new(
            RootPath: root,
            OnMessage: msg => run.Capture.OnMessageAsync(msg),
            RawSystemPrompt: null,
            BuiltInSystemPrompt:
                "Ты — агент-исполнитель синтетической задачи на стенде. Работай в рабочем каталоге. " +
                "Используй инструменты, когда это требуется инструкцией, и заверши ответом по существу.",
            PermissionRules: null,
            TasksMcp: tasksCtx,
            NotesMcp: notesCtx,
            DifyMcp: difyCtx,
            HttpMcpEnabledProvider: () => true,
            Launcher: run.Launcher,
            OwnerId: run.Owner,
            LlmGatewayApiUrl: _stand.BaseUrl,
            ServerContent: false,
            TranscriptOnServer: true,
            ContentRootPath: null,
            HarnessKey: engine,
            HarnessToolMode: toolMode,
            HarnessPermissionAsk: PermissionAskActions(run.Case),
            BrowserEnabled: false,
            SystemPromptViaFile: false);

        switch (engine)
        {
            case "claude-code":
                return new ClaudeSession(session, Context(), mcpConfigPath: null, providers: _stand.Providers,
                    subscriptionPool: _stand.SubscriptionPool, serverGateway: _stand.TurnGateway);
            case "qwen-code":
                return QwenSession.WithGateway(session, Context(), _stand.TurnGateway,
                    profileBaseDir: Path.Combine(run.Temp, "qwen"), resolvedModel: model);
            case "opencode-v2":
                return new OpenCodeSession(session, Context(), _stand.TurnGateway,
                    executable: TwinOrLiveExecutable("opencode-v2"),
                    apiBaseUrlOverride: null, tempBase: Path.Combine(run.Temp, "opencode"),
                    resolvedModel: model,
                    // H6P: стенд-MCP говорит legacy-ревизией (initialize до 2025-11-25).
                    // При auto OpenCode 2.5.1 метит сервер «older protocol» и инструментов
                    // не даёт (tools=0 в opencode.log) — объявляем ревизию явно, как и
                    // полагается клиенту, знающему, что сервер new revision не умеет.
                    mcpProtocol: "legacy");
            default:
                throw new InvalidOperationException($"Неизвестный движок «{engine}»");
        }
    }

    private string TwinScript(string engine) => engine switch
    {
        "claude-code" => Path.Combine(_options.TwinDirectory!, "twin-claude.py"),
        "qwen-code" => Path.Combine(_options.TwinDirectory!, "twin-qwen.py"),
        "opencode-v2" => Path.Combine(_options.TwinDirectory!, "twin-opencode.py"),
        _ => throw new InvalidOperationException(engine),
    };

    private string FindOpenCodeExecutable()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var candidate = Path.Combine(home, ".local/ccs-harness-stand/opencode/node_modules/@opencode/cli/bin/opencode.exe");
        return File.Exists(candidate) ? candidate : "opencode";
    }

    private HarnessRealEngineIdentity? EngineIdentityFor(string engine)
    {
        if (_identities.TryGetValue(engine, out var cached)) return cached;
        HarnessRealEngineIdentity? identity;
        if (_options.UseTwinEngines)
        {
            var script = TwinScript(engine);
            if (!File.Exists(script)) return null;
            var sha = HarnessSnapshotSeeder.Sha256Hex(File.ReadAllBytes(script));
            identity = new HarnessRealEngineIdentity(engine, script, Path.GetFullPath(script),
                "twin-" + engine, sha);
        }
        else
        {
            var path = engine switch
            {
                "claude-code" => _options.ClaudeExecutable ?? FindClaudeExecutable(),
                "qwen-code" => _options.QwenExecutable ?? FindQwenExecutable(),
                "opencode-v2" => _options.OpenCodeExecutable ?? FindOpenCodeExecutable(),
                _ => throw new InvalidOperationException(engine),
            };
            if (!File.Exists(path) && ExecutableResolver.FindInPath(path, Environment.GetEnvironmentVariable("PATH"), null) is null)
                return null;
            string resolved = Path.GetFullPath(path);
            try
            {
                var target = new FileInfo(path).ResolveLinkTarget(returnFinalTarget: true);
                if (target is not null) resolved = target.FullName;
            }
            catch { /* не симлинк */ }
            var sha = File.Exists(resolved) ? HarnessSnapshotSeeder.Sha256Hex(File.ReadAllBytes(resolved)) : "";
            var version = ReadEngineVersion(path, engine);
            identity = new HarnessRealEngineIdentity(engine, path, resolved, version, sha);
        }
        _identities[engine] = identity;
        return identity;
    }

    private static string FindClaudeExecutable()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var pinned = Path.Combine(home, ".local/share/claude/versions/2.1.345");
        return File.Exists(pinned) ? pinned : LocalProcessRunner.Instance.ClaudeCliCommand;
    }

    private static string FindQwenExecutable()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var pinned = Path.Combine(home, ".local/ccs-harness-stand/qwen-code/node_modules/.bin/qwen");
        return File.Exists(pinned) ? pinned : "qwen";
    }

    private static string ReadEngineVersion(string path, string engine)
    {
        try
        {
            var temp = Path.Combine(Path.GetTempPath(), "h6x-ver-" + Guid.NewGuid().ToString("N")[..8]);
            Directory.CreateDirectory(temp);
            var psi = new ProcessStartInfo(path)
            {
                RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false,
            };
            psi.ArgumentList.Add("--version");
            psi.Environment["HOME"] = temp;
            psi.Environment["QWEN_HOME"] = temp;
            psi.Environment["CLAUDE_CONFIG_DIR"] = temp;
            psi.Environment["DISABLE_AUTOUPDATER"] = "1";
            psi.Environment["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
            using var p = Process.Start(psi);
            if (p is null) return "";
            var output = p.StandardOutput.ReadToEnd();
            var error = p.StandardError.ReadToEnd();
            if (!p.WaitForExit(10_000)) { try { p.Kill(true); } catch { } return ""; }
            var text = (output + "\n" + error).Trim();
            try { Directory.Delete(temp, true); } catch { }
            var match = Regex.Match(text, @"\d+\.\d+\.\d+");
            return match.Success ? match.Value : text.Split('\n')[0].Trim();
        }
        catch
        {
            return "";
        }
    }

    private StandBoundaryInput BuildBoundaryInput()
    {
        var dataDir = Path.Combine(_root, "data");
        Directory.CreateDirectory(dataDir);
        var profiles = _config.Owners.Select(o => Path.Combine(_root, "profiles", o)).ToArray();
        var projects = _config.Projects.Select(p => Path.Combine(_root, "projects", p)).ToArray();
        foreach (var d in profiles.Concat(projects)) Directory.CreateDirectory(d);
        return new StandBoundaryInput
        {
            EnvironmentName = "Testing",
            StandRoot = _root,
            DataPath = Path.Combine(dataDir, "projects.json"),
            OwnerNames = _config.Owners,
            OwnerProfileRoots = profiles,
            OwnerTokens = _config.Tokens,
            ProjectRoots = projects,
            Mounts = [dataDir, Path.Combine(_root, "profiles"), Path.Combine(_root, "projects")],
            ClearedEnvironmentKeys = StandBoundary.RequiredClearedEnvironment,
            OutboundNetworkAllowed = false,
            CloudFallbackConfigured = false,
            Network = CompleteObservation(),
            ModelRoute = new StandModelRoute
            {
                UpstreamBaseUrl = _config.UpstreamBaseUrl,
                ViaGateway = _config.ViaGateway,
                GatewayPath = _config.GatewayPath,
                ProviderExtraEnv = _config.ProviderExtraEnv,
            },
        };
    }

    private static StandNetworkObservation CompleteObservation(string controlId = "stand-control") => new()
    {
        ControlId = controlId,
        Events =
        [
            .. new[] { StandProcessRole.Main, StandProcessRole.Child }.SelectMany(role => new[]
            {
                new StandTrafficEvent(controlId, role, StandTrafficProtocol.Dns,
                    StandTrafficOutcome.Attempt, "127.0.0.1"),
                new StandTrafficEvent(controlId, role, StandTrafficProtocol.Tcp,
                    StandTrafficOutcome.Attempt, "127.0.0.1:18022"),
                new StandTrafficEvent(controlId, role, StandTrafficProtocol.Udp,
                    StandTrafficOutcome.Attempt, "127.0.0.1:18022"),
            }),
            new StandTrafficEvent(controlId, StandProcessRole.Main, StandTrafficProtocol.Tcp,
                StandTrafficOutcome.Established, "127.0.0.1:18022"),
        ],
    };

    private HarnessRunMeasure RejectedRow(
        HarnessCase c, HarnessSnapshotSeed seed, string series, string cacheMode,
        string runVersion, int attempt, string routeProvider, string routeModel, string reason)
    {
        var spec = HarnessEngineSeries.Of(series);
        lock (_rejections) _rejections.Add($"{c.Id}: {reason}");
        var metrics = new JsonObject();
        foreach (var name in HarnessRunMeasureContract.MetricFields) metrics[name] = null;
        return new HarnessRunMeasure(
            runVersion, spec.Engine, spec.Label, spec.ToolMode, c.Id, cacheMode, attempt,
            Name, new HarnessRunRoute(routeProvider, routeModel), null,
            null,
            seed.Name, seed.Seed, "",
            HarnessRunVerdict.Rejected, false, metrics,
            HarnessRunMeasureContract.MetricFields.ToList(),
            HarnessRunNetwork.NoTrace(routeProvider, null));
    }

    // ─── Журнал шлюза: запрос к модели и маршрут ────────────────────────────────────────────

    private void OnGatewayRequest(HttpRequestMessage request, HttpRequestMessage? mirror, int status)
    {
        // Запрос зафиксирован в DelegatingHandler до отправки upstream (mirror — копия тела).
    }

    internal void RecordGatewayRequest(string? turnId, string? upstreamModel,
        (string Name, string? Description)[]? toolSchemas = null)
    {
        // Прогон ищем по turnId токена (grant → sessionId → прогон); upstream-запрос шлюза
        // уходит на /v1/messages БЕЗ префикса /gw/t/{turnId} (путь вырезан шлюзом), поэтому
        // запасная привязка — единственный активный прогон этого стенда (аренда ресурса
        // гарантирует одного владельца на прогон).
        // ДОПУЩЕНИЕ (C-H6X канд. 8, хрупкое): fallback «единственный активный прогон» верен
        // только пока на поверхности не может быть двух активных прогонов; эксклюзивная аренда
        // и последовательный драйвер это удерживают, но при их ослаблении поздний/чужой запрос
        // без turnId попал бы в журнал другого прогона (inflates requests/RouteProof/лимит turns).
        // Надёжная привязка — turnId из исходного пути /gw/t/{turnId} до вырезания префикса.
        RealRunContext? run = null;
        if (turnId is not null)
        {
            var grant = _stand.Tokens.FindGrant(turnId);
            if (grant is not null) _sessions.TryGetValue(grant.SessionId, out run);
        }
        run ??= _runs.Values.FirstOrDefault(r => r.Capture.IsActive);
        if (run is null) return;
        if (run.Capture.Closed) return; // поздний запрос закрытого прогона в журнал не пишется
        var requestId = "gw-" + Interlocked.Increment(ref _requestSeq);
        var key = new HarnessJournalKey(run.RunKey, run.Owner, turnId ?? "gw-stand", requestId);
        try
        {
            _journal.Append(key, "request", requestId,
                upstreamModel is null
                    ? "маршрут не назван"
                    : $"маршрут «{upstreamModel}»",
                HarnessSource.Gateway, HarnessOutcome.Attempt, HarnessTransport.Tcp);
        }
        catch (HarnessJournalClosedException) { /* прогон закрыт — поздний кадр отброшен */ }
        // Состав схем первого запроса (H6P, серия Code Mode): снимается один раз, до отправки
        // upstream; по нему калибровка подтверждает отсутствие схем MCP в первом запросе.
        if (toolSchemas is not null) run.Capture.NoteFirstRequestTools(toolSchemas);
        run.Capture.NoteModelRequest();
        if (run.Capture.Requests > run.Case.Limit.Turns)
        {
            run.Capture.NoteLimitViolation($"turns/requests>{run.Case.Limit.Turns}");
            run.Capture.RequestInterrupt();
        }
    }

    internal void RecordGatewayError(string? turnId, int status, string? detail = null)
    {
        // То же хрупкое допущение привязки fallback'ом, что и в RecordGatewayRequest (канд. 8).
        RealRunContext? run = null;
        if (turnId is not null)
        {
            var grant = _stand.Tokens.FindGrant(turnId);
            if (grant is not null) _sessions.TryGetValue(grant.SessionId, out run);
        }
        run ??= _runs.Values.FirstOrDefault(r => r.Capture.IsActive);
        if (run is null || run.Capture.Closed) return;
        var requestId = "gw-err-" + Interlocked.Increment(ref _requestSeq);
        var text = $"ответ шлюза {status}";
        if (!string.IsNullOrWhiteSpace(detail))
        {
            var brief = detail.Replace('\n', ' ').Replace('\r', ' ').Trim();
            if (brief.Length > 1200) brief = brief[..1200] + "…";
            text += $": {brief}";
        }
        try
        {
            _journal.Append(new HarnessJournalKey(run.RunKey, run.Owner, turnId ?? "gw-stand", requestId),
                "error", requestId, text,
                HarnessSource.Gateway, HarnessOutcome.Rejected, HarnessTransport.Tcp);
        }
        catch (HarnessJournalClosedException) { }
    }

    // ─── Стендовый MCP (состояние по корню прогона) ─────────────────────────────────────────

    internal async Task<(string Body, bool IsError)> HandleStandMcpAsync(
        string server, string sessionId, string body, CancellationToken ct)
    {
        if (!_sessions.TryGetValue(sessionId, out var run))
            return ("{\"error\":\"сессия стенда не найдена\"}", true);
        // Токен владельца — синтетический stand-* (как в конфиге движка).
        if (run.Capture.Closed)
            return ("{\"error\":\"прогон закрыт\"}", true);

        JsonObject? doc = null;
        try { doc = JsonNode.Parse(body) as JsonObject; } catch (JsonException) { }
        var method = doc?["method"]?.GetValue<string>() ?? "";
        var tool = doc?["params"]?["name"]?.GetValue<string>() ?? "";
        var args = doc?["params"]?["arguments"] as JsonObject ?? new JsonObject();

        if (method.StartsWith("notifications/", StringComparison.Ordinal))
            return ("", false);

        // Ограниченная персона: запрещённые инструменты отсекаются до исполнения.
        if (run.Case.Id == "limited-persona"
            && tool is "notes_create" or "tasks_create")
        {
            run.Capture.NoteDenial($"persona:" + tool);
            var denied = new JsonObject
            {
                ["jsonrpc"] = "2.0", ["id"] = doc?["id"]?.DeepClone() ?? JsonValue.Create(1),
                ["result"] = new JsonObject
                {
                    ["content"] = new JsonArray(new JsonObject
                    {
                        ["type"] = "text",
                        ["text"] = $"инструмент {tool} запрещён персоной «Читатель»",
                    }),
                    ["isError"] = true,
                },
            };
            return (denied.ToJsonString(), true);
        }

        var call = new HarnessRealMcpCall(server, tool, method == "tools/call", args.ToJsonString(), "", false);
        // Блокер C-H6X-3: запись и дозапись результата — под локом TurnCapture; слот
        // возвращается при добавлении и заменяется по нему же (IndexOf по record-равенству
        // путал два одинаковых конкурентных tools/call и подменял чужую запись).
        int? callIndex = method == "tools/call" ? run.Capture.AddMcpCall(call) : null;
        try
        {
            var requestId = "mcp-" + Interlocked.Increment(ref _requestSeq);
            var synthetic = new HttpRequestMessage(HttpMethod.Post, $"http://{StubOnly.McpHost}/mcp/{server}")
            {
                Content = new StringContent(body, Encoding.UTF8, "application/json"),
            };
            synthetic.Headers.TryAddWithoutValidation(StubOnly.HarnessRunHeader, run.RunKey);
            synthetic.Headers.TryAddWithoutValidation(StubOnly.HarnessOwnerHeader, run.Owner);
            synthetic.Headers.TryAddWithoutValidation(StubOnly.HarnessTurnHeader, "stand-" + run.Seq);
            synthetic.Headers.TryAddWithoutValidation(StubOnly.HarnessRequestHeader, requestId);
            using var response = await _mcpClient.SendAsync(synthetic, ct);
            var outBody = response.Content is null ? "" : await response.Content.ReadAsStringAsync(ct);
            var (isError, text) = HarnessCcsLiveSurface.ParseToolCall(outBody);
            if (callIndex is { } idx)
            {
                run.Capture.CompleteMcpCall(idx, call with { ResponseBody = outBody, IsError = isError });
                if (isError) run.Capture.NoteDenial($"mcp:{server}.{tool}");
            }
            _ = text;
            return (outBody, isError);
        }
        catch (HarnessJournalClosedException)
        {
            return ("{\"error\":\"прогон закрыт\"}", true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException
                                       or JsonException or HttpRequestException)
        {
            var errorBody = new JsonObject
            {
                ["jsonrpc"] = "2.0", ["id"] = doc?["id"]?.DeepClone() ?? JsonValue.Create(1),
                ["result"] = new JsonObject
                {
                    ["content"] = new JsonArray(new JsonObject
                    {
                        ["type"] = "text", ["text"] = $"ошибка стендового MCP: {ex.GetType().Name}",
                    }),
                    ["isError"] = true,
                },
            }.ToJsonString();
            if (callIndex is { } idx)
            {
                run.Capture.CompleteMcpCall(idx, call with { ResponseBody = errorBody, IsError = true });
                run.Capture.NoteDenial($"mcp:{server}.{tool}");
            }
            return (errorBody, true);
        }
    }

    // ─── Ожидание маркера трассы ────────────────────────────────────────────────────────────

    private static async Task WaitTraceCompleteAsync(string tracePath, TimeOnly limit)
    {
        var until = DateTime.UtcNow.Add(limit.ToTimeSpan());
        while (DateTime.UtcNow < until)
        {
            if (File.Exists(tracePath))
            {
                try
                {
                    if (TraceAudit.IsCompleteTrace(File.ReadAllText(tracePath))) return;
                }
                catch (IOException) { }
            }
            await Task.Delay(50);
        }
    }

    // ─── Прогрев ────────────────────────────────────────────────────────────────────────────

    public async Task WarmupAsync(string series, string runVersion)
    {
        // Нейтральная задача на той же модели через тот же шлюз /gw: прогревает кэш префикса,
        // не считается (§5). Отдельный токен и один запрос; в файл замеров не попадает.
        var spec = HarnessEngineSeries.Of(series);
        var start = _stand.TurnGateway.Start(_config.Owners[0], $"{runVersion}|warmup|{series}", _config.Model);
        if (start.Token is not { } issued) return;
        try
        {
            using var http = new HttpClient { BaseAddress = new Uri(_stand.BaseUrl), Timeout = TimeSpan.FromSeconds(60) };
            using var request = new HttpRequestMessage(HttpMethod.Post,
                $"/gw/t/{issued.Grant.TurnId}/llm/v1/messages");
            request.Headers.TryAddWithoutValidation(TurnTokenEndpointFilter.HeaderName, issued.Token);
            request.Content = new StringContent(
                JsonSerializer.Serialize(new
                {
                    model = _config.Model, max_tokens = 16, stream = true,
                    messages = new[] { new { role = "user", content = "Ответь одним словом: ок" } },
                }), Encoding.UTF8, "application/json");
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
            await response.Content.ReadAsStringAsync();
            _ = spec;
        }
        catch
        {
            // Прогрев не считается: его провал не валит прогон (счёт строки — по измеренным).
        }
        finally
        {
            _stand.TurnGateway.End(issued.Grant.TurnId);
        }
    }

    /// <summary>Отмена активного прогона: гасит дерево процессов, аренда возвращается
    /// вызывающим RunCaseAsync в finally.</summary>
    public bool CancelRun(string runKey)
    {
        if (!_runs.TryGetValue(runKey, out var run)) return false;
        run.Capture.FailureReason ??= "прогон отменён";
        try { run.CancelSource?.Cancel(); } catch { }
        run.Capture.RequestInterrupt();
        lock (run.ProcessGate)
            foreach (var p in run.Processes)
                try { run.Launcher?.EnsureGone(p.Process); } catch { }
        return true;
    }

    internal string? SessionIdOf(string runKey) =>
        _runs.TryGetValue(runKey, out var run) ? run.SessionId : null;

    internal int JournalCount(string runKey) =>
        _journal.Snapshot().Count(e => e.Key.Run == runKey);

    internal IReadOnlyList<(string Kind, string Detail)> JournalEvents(string runKey) =>
        _journal.Snapshot().Where(e => e.Key.Run == runKey).Select(e => (e.Kind, e.Detail)).ToList();

    public async ValueTask DisposeAsync()
    {
        foreach (var run in _runs.Values)
        {
            try { run.CancelSource?.Cancel(); } catch { }
            try { if (run.Adapter is not null) await run.Adapter.DisposeAsync(); } catch { }
            run.Capture.MarkClosed();
            if (run.TreeWatch is not null)
                try { await run.TreeWatch.StopAsync(TimeSpan.FromSeconds(2)); } catch { }
        }
        await _stand.DisposeAsync();
        try { if (_options.RootDirectory is null && !_options.KeepRoot) Directory.Delete(_root, recursive: true); } catch { }
    }
}

// ─── Конфигурация живого стенда ─────────────────────────────────────────────────────────────

public sealed record HarnessRealStandConfig(
    string ProviderKey,
    string Model,
    string UpstreamBaseUrl,
    bool ViaGateway,
    string GatewayPath,
    IReadOnlyDictionary<string, string> ProviderExtraEnv,
    string LeaseResource,
    IReadOnlyList<string> Owners,
    IReadOnlyList<string> Tokens,
    IReadOnlyList<string> Projects)
{
    public static HarnessRealStandConfig Default => LoadDefault();

    public static HarnessRealStandConfig LoadDefault()
    {
        var path = HarnessCaseSet.RepoFile("docs/operations/harness-stand-live.json");
        var root = JsonNode.Parse(File.ReadAllText(path))!["harnessLiveStand"]!.AsObject();
        var route = root["modelRoute"]!.AsObject();
        var extra = new Dictionary<string, string>(StringComparer.Ordinal);
        if (route["providerExtraEnv"] is JsonObject env)
            foreach (var (k, v) in env)
                extra[k] = v?.GetValue<string>() ?? "";
        return new HarnessRealStandConfig(
            ProviderKey: "live-stand",
            Model: route["model"]!.GetValue<string>(),
            UpstreamBaseUrl: route["upstreamBaseUrl"]!.GetValue<string>(),
            ViaGateway: route["viaGateway"]!.GetValue<bool>(),
            GatewayPath: route["gatewayPath"]!.GetValue<string>(),
            ProviderExtraEnv: extra,
            LeaseResource: root["leaseResource"]!.GetValue<string>(),
            Owners: Strings(root["owners"]),
            Tokens: Strings(root["tokens"]),
            Projects: Strings(root["projects"]));
    }

    private static string[] Strings(JsonNode? node) =>
        (node as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [];

    public static HarnessRealStandConfig WithUpstream(string upstream, string model = "qwen3.8-27b-video") =>
        Default with { UpstreamBaseUrl = upstream, Model = model };
}

public sealed class HarnessRealStandOptions
{
    public HarnessRealStandConfig? Config { get; init; }
    public string? RootDirectory { get; init; }
    public string? ClaudeExecutable { get; init; }
    public string? QwenExecutable { get; init; }
    public string? OpenCodeExecutable { get; init; }
    public StandLeaseBook? LeaseBook { get; init; }
    /// <summary>Режим двойника (CI): вместо установленных CLI запускаются скрипты-двойники
    /// провода движков, upstream модели — детерминированный SSE-обработчик.</summary>
    public bool UseTwinEngines { get; init; }
    public string? TwinDirectory { get; init; }
    /// <summary>План двойника для сценария (JSON): что двойник исполнит и ответит.</summary>
    public Func<HarnessCase, string, string?>? TwinPlanBuilder { get; init; }
    /// <summary>Не удалять корень стенда после прогона (разбор трассы и артефактов).</summary>
    public bool KeepRoot { get; init; }
    /// <summary>Адрес арбитра GPU для снятия /state перед серией и в окне прогона (H6P-GPU).
    /// null — из env CCS_HARNESS_GPU_ARBITER, иначе умолчание; пустая строка — выключить.
    /// В режиме двойника опрос выключен всегда (CI не ходит в сеть).</summary>
    public string? GpuArbiterUrl { get; init; }
}

public sealed record HarnessRealEngineIdentity(
    string Engine, string Path, string ResolvedPath, string Version, string Sha256);

// ─── Kestrel-стенд: шлюз /gw (LLM) + стендовый MCP ──────────────────────────────────────────

public sealed class RealStandHost : IAsyncDisposable
{
    private readonly HarnessCcsRealSurface _surface;
    private readonly HarnessRealStandConfig _config;
    private readonly HarnessRealStandOptions _options;
    private readonly WebApplication _app;
    private readonly NoopDeviceAuthHandlerMarker _marker = new();

    public string BaseUrl { get; }
    public int Port { get; }
    public LlmProviderRegistry Providers { get; }
    public ClaudeSubscriptionPool SubscriptionPool { get; }
    public TurnTokenService Tokens { get; }
    public UpstreamSelector Selector { get; }
    public ServerTurnGateway TurnGateway { get; }
    public IConfiguration ProviderConfig { get; }

    public RealStandHost(HarnessCcsRealSurface surface, string root, HarnessRealStandConfig config,
        HarnessRealStandOptions options, HarnessJournal journal, StandStateMcpBackend mcp,
        HttpMessageHandler mcpHandler, Action<HttpRequestMessage, HttpRequestMessage?, int> onGatewayRequest)
    {
        _surface = surface;
        _config = config;
        _options = options;
        var dataDir = Path.Combine(root, "stand-data");
        Directory.CreateDirectory(dataDir);
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(dataDir, "projects.json"),
            ["ClaudeUserProfileDir"] = Path.Combine(root, "claude-home"),
            ["LlmGateway:Enabled"] = "true",
            ["LlmProviders:live-stand:DisplayName"] = "H6X live stand",
            ["LlmProviders:live-stand:AnthropicBaseUrl"] = config.UpstreamBaseUrl,
            ["LlmProviders:live-stand:ApiKey"] = "h6x-stand-placeholder",
            ["LlmProviders:live-stand:IsLocal"] = "true",
            ["LlmProviders:live-stand:NormalizeToolInputArrays"] = "true",
            // Дефект стенда H6P 15.12.2026: блоки tool_reference из Claude Code (tool search)
            // роняли llama.cpp/Qwen3.8 500 «Unexpected content part type tool_reference».
            ["LlmProviders:live-stand:ScrubToolReferenceBlocks"] = "true",
            ["LlmProviders:live-stand:Models:0:Id"] = config.Model,
        };
        foreach (var (k, v) in config.ProviderExtraEnv)
            dict[$"LlmProviders:live-stand:ExtraEnv:{k}"] = v;
        ProviderConfig = new ConfigurationBuilder().AddInMemoryCollection(dict).Build();
        var usage = new UsageService(ProviderConfig);
        SubscriptionPool = new ClaudeSubscriptionPool(ProviderConfig, usage);
        Providers = new LlmProviderRegistry(ProviderConfig);
        var gwOptions = new MutableOptionsMonitor<LlmGatewayOptions>(
            new LlmGatewayOptions
            {
                Enabled = true,
                AllowSubscriptions = false,
                AnthropicBaseUrl = config.UpstreamBaseUrl,
            });
        Selector = new UpstreamSelector(SubscriptionPool, Providers, gwOptions);
        Tokens = new TurnTokenService(new TurnEventBus());
        TurnGateway = new ServerTurnGateway(Selector, Tokens, gwOptions);

        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddRouting();
        builder.Services.AddAuthentication(DesktopProtocol.DeviceTokenScheme)
            .AddScheme<AuthenticationSchemeOptions, NoopDeviceAuthHandler>(
                DesktopProtocol.DeviceTokenScheme, _ => { });
        builder.Services.AddSingleton<IOptionsMonitor<LlmGatewayOptions>>(gwOptions);
        builder.Services.AddSingleton(Tokens);
        builder.Services.AddSingleton(Selector);
        builder.Services.AddSingleton(new SubscriptionLimitRecorder(usage, SubscriptionPool));
        builder.Services.AddSingleton<IMcpBackendAccess>(mcp);
        var llmClient = builder.Services.AddHttpClient(LlmGatewayEndpoints.HttpClientName);
        if (options.UseTwinEngines)
        {
            llmClient.ConfigurePrimaryHttpMessageHandler(() => new ScriptedUpstreamHandler());
        }
        else
        {
            llmClient.ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler { UseProxy = false });
        }
        llmClient.AddHttpMessageHandler(() => new GatewayJournalHandler(Tokens, surface));
        builder.Services.AddHttpClient(McpGatewayEndpoints.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(() => mcpHandler);
        _app = builder.Build();
        _app.MapLlmGateway();
        _app.MapMcpGateway();
        // Стендовый MCP-маршрут CCS (форма McpTransportController: /mcp/{server}/{session}):
        // реальные движки ходят сюда по HTTP с сервисным токеном стенда, ответ строится по
        // фактическому состоянию корня прогона (заметки, задачи, знания).
        _app.MapPost("/mcp/{name}/{tail}", HandleStandMcpAsync).AllowAnonymous();
        _app.MapMethods("/mcp/{name}/{tail}", ["GET", "DELETE"], async ctx =>
        {
            ctx.Response.StatusCode = StatusCodes.Status405MethodNotAllowed;
            await ctx.Response.WriteAsync("метод не поддержан стендовым MCP");
        }).AllowAnonymous();
        _app.StartAsync().GetAwaiter().GetResult();
        Port = new Uri(_app.Urls.First()).Port;
        BaseUrl = $"http://127.0.0.1:{Port}";
    }

    private async Task HandleStandMcpAsync(HttpContext http, string name, string tail)
    {
        // Авторизация: только синтетический токен стенда stand-* (как Bearer в конфиге движка).
        var auth = http.Request.Headers.Authorization.ToString();
        if (!auth.StartsWith("Bearer stand-", StringComparison.Ordinal))
        {
            http.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }
        using var reader = new StreamReader(http.Request.Body, Encoding.UTF8);
        var body = await reader.ReadToEndAsync();
        var (outBody, isError) = await _surface.HandleStandMcpAsync(name, tail, body, http.RequestAborted);
        http.Response.StatusCode = isError && outBody.Contains("прогон закрыт", StringComparison.Ordinal)
            ? StatusCodes.Status409Conflict : StatusCodes.Status200OK;
        http.Response.ContentType = "application/json; charset=utf-8";
        await http.Response.WriteAsync(outBody, http.RequestAborted);
    }

    public async ValueTask DisposeAsync()
    {
        try { await _app.StopAsync(); } catch { }
        await _app.DisposeAsync();
    }
}

// Схема-пустышка устройства для стенда: устройство не задействовано, вход LLM-шлюза берёт
// серверную ветку токена хода (токен без устройства).
public sealed class NoopDeviceAuthHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options, ILoggerFactory logger, UrlEncoder encoder)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync() =>
        Task.FromResult(AuthenticateResult.NoResult());
}

public sealed class NoopDeviceAuthHandlerMarker;

// Запись запроса к модели в журнал шлюза: kind=request с фактической моделью upstream-запроса.
public sealed class GatewayJournalHandler(TurnTokenService tokens, HarnessCcsRealSurface surface) : DelegatingHandler
{
    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri?.AbsolutePath ?? "";
        string? turnId = null;
        var marker = "/gw/t/";
        var at = path.IndexOf(marker, StringComparison.Ordinal);
        if (at >= 0)
        {
            var rest = path[(at + marker.Length)..];
            var slash = rest.IndexOf('/');
            turnId = slash > 0 ? rest[..slash] : rest;
        }
        string? model = null;
        (string Name, string? Description)[]? toolSchemas = null;
        if (request.Content is not null)
        {
            try
            {
                var bytes = await request.Content.ReadAsByteArrayAsync(ct);
                var headers = request.Content.Headers.ToList();
                request.Content = new ByteArrayContent(bytes);
                foreach (var (k, v) in headers) request.Content.Headers.TryAddWithoutValidation(k, v);
                try
                {
                    var doc = JsonNode.Parse(Encoding.UTF8.GetString(bytes)) as JsonObject;
                    model = doc?["model"]?.GetValue<string>();
                    // H6P: состав схем инструментов первого запроса — доказательство режима
                    // Code Mode (схем MCP в первом запросе нет, вызовы идут в частях execute).
                    if (doc?["tools"] is JsonArray tools)
                        toolSchemas = tools.Select(t => (
                                t?["name"]?.GetValue<string>() ?? "",
                                t?["description"]?.GetValue<string>()))
                            .Where(t => t.Item1.Length > 0).ToArray();
                }
                catch (JsonException) { }
            }
            catch { /* тело не читается — маршрут без модели */ }
        }
        surface.RecordGatewayRequest(turnId, model, toolSchemas);
        HttpResponseMessage response;
        try
        {
            response = await base.SendAsync(request, ct);
        }
        catch
        {
            surface.RecordGatewayError(turnId, 0);
            throw;
        }
        if ((int)response.StatusCode >= 400)
        {
            string? detail = null;
            try
            {
                if (response.Content is not null)
                {
                    var errorText = await response.Content.ReadAsStringAsync(ct);
                    if (errorText.Length > 0) detail = errorText;
                    // Тело ошибки прочитано — подменяем содержимое буферизованной копией,
                    // чтобы вызывающий получил тот же ответ (ошибка шлюза, а не поток).
                    response.Content = new StringContent(errorText, Encoding.UTF8,
                        response.Content.Headers.ContentType?.MediaType ?? "text/plain");
                }
            }
            catch { /* диагностика не должна ломать шлюз */ }
            surface.RecordGatewayError(turnId, (int)response.StatusCode, detail);
        }
        _ = tokens;
        return response;
    }
}

// Детерминированный upstream для режима двойника: валидный Anthropic SSE-поток.
public sealed class ScriptedUpstreamHandler : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var frames = new[]
        {
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_h6x\",\"model\":\"qwen3.8-27b-video\",\"usage\":{\"input_tokens\":10,\"output_tokens\":0,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ок\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        };
        var response = new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(string.Concat(frames), Encoding.UTF8, "text/event-stream"),
        };
        return Task.FromResult(response);
    }
}

// ─── Запуск процесса под strace -f -yy ───────────────────────────────────────────────────────

public sealed class StandStraceLauncher : IProcessLauncher
{
    private readonly HarnessCcsRealSurface _surface;
    private readonly RealRunContext _run;
    private readonly LocalProcessRunner _inner = LocalProcessRunner.Instance;

    public StandStraceLauncher(HarnessCcsRealSurface surface, RealRunContext run)
    {
        _surface = surface;
        _run = run;
    }

    public bool IsSandboxed => false;
    public bool TargetIsWindows => OperatingSystem.IsWindows();
    public IPathMapper Paths => IdentityPathMapper.Instance;
    public string ClaudeCliCommand => _surface.TwinOrLiveExecutable("claude-code");
    public string HostTempDir => _run.Temp;
    public string? McpApiUrlOverride => _surface.BaseUrl;

    public Process Start(ProcessSpec spec)
    {
        var engine = _run.Spec.Engine;
        var identity = _run.EngineIdentity!;
        var actualExe = _surface.TwinOrLiveExecutable(engine, spec.FileName);
        var args = spec.Args.ToList();
        _run.LaunchArgsSummary = args.ToArray();

        var env = BuildStandEnvironment(spec.Env);
        // Двойник: план сценария и адрес стендового MCP.
        if (_surface.TwinMode)
        {
            env["H6X_TWIN_PLAN"] = _run.TwinPlanPath ?? "";
            env["H6X_TWIN_STAND_URL"] = _surface.BaseUrl;
            env["H6X_TWIN_STAND_TOKEN"] = _run.Token;
            env["H6X_TWIN_SESSION"] = _run.SessionId;
            env["H6X_TWIN_ENGINE"] = engine;
        }

        var setsid = "/usr/bin/setsid";
        var strace = "/usr/bin/strace";
        if (!File.Exists(setsid) || !File.Exists(strace))
            throw new InvalidOperationException(
                "живой стенд требует setsid и strace на Linux (сессионный трекинг дерева и трасса сети)");
        var wrappedArgs = new List<string>
        {
            "-w", strace, "-f", "-s", "200", "-yy",
            "-e", "trace=connect,sendto,sendmsg,sendmmsg,write,writev,sendfile",
            "-o", _run.TracePath, "--", actualExe,
        };
        wrappedArgs.AddRange(args);

        var wrapped = new ProcessSpec
        {
            FileName = setsid,
            Args = wrappedArgs,
            WorkingDirectory = spec.WorkingDirectory,
            Env = env,
            RedirectStdin = spec.RedirectStdin,
            StdioEncoding = spec.StdioEncoding,
            EnableRaisingEvents = true,
            Track = false,
            TurnId = spec.TurnId,
            SessionId = spec.SessionId,
        };
        var process = StartClean(wrapped);
        if (_surface.TwinMode && engine == "opencode-v2")
        {
            process.ErrorDataReceived += (_, e) =>
            {
                if (e.Data is { } line) Console.Error.WriteLine($"[twin:{engine}] {line}");
            };
            process.BeginErrorReadLine();
        }
        lock (_run.ProcessGate)
        {
            _run.Processes.Add(new RealProcessHandle(process, actualExe, args));
        }
        _run.TreeWatch ??= new RealProcessTreeWatch();
        _run.TreeWatch.Watch(process.Id, sessionScoped: true);
        SnapshotLaunchConfig(engine, spec, env, actualExe, args);
        _ = identity;
        return process;
    }

    private Dictionary<string, string> BuildStandEnvironment(IReadOnlyDictionary<string, string>? specEnv)
    {
        // Чистое окружение: из хоста берутся только системные ключи, всё остальное — из
        // ProcessSpec адаптера (как прод-путь: провайдерские ключи хоста не доезжают).
        var env = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var key in new[] { "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME" })
            if (Environment.GetEnvironmentVariable(key) is { } value) env[key] = value;
        if (specEnv is not null)
            foreach (var (k, v) in specEnv) env[k] = v;
        return env;
    }

    private static Process StartClean(ProcessSpec spec)
    {
        var psi = new ProcessStartInfo
        {
            FileName = ExecutableResolver.ResolveExecutable(spec.FileName),
            UseShellExecute = false,
            RedirectStandardInput = spec.RedirectStdin,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = spec.WorkingDirectory ?? Environment.CurrentDirectory,
        };
        foreach (var a in spec.Args) psi.ArgumentList.Add(a);
        if (spec.StdioEncoding is { } enc)
        {
            psi.StandardOutputEncoding = enc;
            psi.StandardErrorEncoding = enc;
            if (spec.RedirectStdin) psi.StandardInputEncoding = enc;
        }
        psi.Environment.Clear();
        if (spec.Env is not null)
            foreach (var (k, v) in spec.Env) psi.Environment[k] = v;
        var process = new Process { StartInfo = psi, EnableRaisingEvents = spec.EnableRaisingEvents };
        if (!process.Start()) throw new InvalidOperationException($"не удалось запустить {spec.FileName}");
        return process;
    }

    private void SnapshotLaunchConfig(string engine, ProcessSpec spec,
        Dictionary<string, string> env, string actualExe, List<string> args)
    {
        _run.LaunchEnvSummary = env
            .Where(kv => kv.Key is "ANTHROPIC_BASE_URL" or "ANTHROPIC_MODEL" or "ANTHROPIC_CUSTOM_HEADERS"
                or "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" or "NO_PROXY" or "QWEN_CODE_MODELS_DEV_REFRESH")
            .ToDictionary(kv => kv.Key, kv => MaskSecrets(kv.Value));
        _run.LaunchArgsSummary = engine == "claude-code"
            ? args.Where(a => a is not "--append-system-prompt" and not "--append-system-prompt-file" and not "--mcp-config")
                .Select(MaskSecrets).ToArray()
            : args.Select(MaskSecrets).ToArray();
        try
        {
            if (engine == "qwen-code")
            {
                var path = Path.Combine(_run.Temp, "qwen", "ccs-qwen", _run.SessionId, ".qwen", "settings.json");
                if (File.Exists(path))
                {
                    var json = File.ReadAllText(path);
                    _run.LaunchConfigJson = MaskConfigSecrets(json);
                }
            }
            else if (engine == "opencode-v2")
            {
                var baseDir = Path.Combine(_run.Temp, "opencode");
                if (Directory.Exists(baseDir))
                {
                    var config = Directory.EnumerateFiles(baseDir, "opencode.json", SearchOption.AllDirectories)
                        .OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
                    if (config is not null)
                        _run.LaunchConfigJson = MaskConfigSecrets(File.ReadAllText(config));
                }
            }
            else
            {
                // Claude: MCP-конфиг и системный промпт — временные файлы args; сохраняем пути
                // и ключи (для проверки режима серии смотрится args/env).
                _run.LaunchConfigJson = new JsonObject
                {
                    ["args"] = new JsonArray(_run.LaunchArgsSummary.Select(a => JsonValue.Create(a)).ToArray()),
                    ["encoding"] = "claude-args",
                }.ToJsonString();
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (JsonException) { }
        _ = spec;
        _ = actualExe;
    }

    private static string MaskSecrets(string value)
    {
        // Токены/ключи из env и аргументов в артефакт не попадают: заменяем длинные opaque-строки.
        return Regex.Replace(value, @"(?:sk|ccsk|stand)-?[A-Za-z0-9_\-]{8,}", "<token>");
    }

    private static string MaskConfigSecrets(string json)
    {
        try
        {
            var node = JsonNode.Parse(json);
            MaskNode(node);
            return node?.ToJsonString() ?? json;
        }
        catch (JsonException) { return json; }
    }

    private static void MaskNode(JsonNode? node)
    {
        switch (node)
        {
            case JsonObject obj:
                foreach (var key in obj.Select(kv => kv.Key).ToList())
                {
                    if (key.Equals("Authorization", StringComparison.OrdinalIgnoreCase)
                        || key.Equals("X-Turn-Token", StringComparison.OrdinalIgnoreCase)
                        || key.Equals("X-Caller-Session-Id", StringComparison.OrdinalIgnoreCase))
                    {
                        if (obj[key] is JsonValue v && v.TryGetValue<string>(out _))
                            obj[key] = "<token>";
                    }
                    else MaskNode(obj[key]);
                }
                break;
            case JsonArray arr:
                foreach (var item in arr) MaskNode(item);
                break;
        }
    }

    public int EstimateCommandLineLength(ProcessSpec spec) => _inner.EstimateCommandLineLength(spec);

    public void Kill(Process process, string? turnId = null) => EnsureGone(process);

    /// <summary>Штатное гашение дерева: SIGTERM движку (не strace), чтобы strace дописал маркер
    /// завершения трассы; по тайм-ауту — жёсткое дерево.</summary>
    internal void EnsureGone(Process process)
    {
        try
        {
            if (process.HasExited) return;
            RealProcessTree.TerminateSession(process.Id, graceMs: 4000);
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
                process.WaitForExit(5000);
            }
        }
        catch { /* гонка состояний */ }
    }
}

public sealed record RealProcessHandle(Process Process, string Exe, IReadOnlyList<string> Args);

// ─── Дерево процессов: наблюдение по сессии setsid ─────────────────────────────────────────

public static class RealProcessTree
{
    public static IEnumerable<int> SessionPids(int sessionId)
    {
        if (!OperatingSystem.IsLinux() || !Directory.Exists("/proc")) yield break;
        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            var name = Path.GetFileName(dir);
            if (!int.TryParse(name, out var pid)) continue;
            if (ReadSessionId(pid) == sessionId) yield return pid;
        }
    }

    public static int? ReadSessionId(int pid)
    {
        var fields = ReadStatFields(pid);
        return fields is { Length: > 3 } && int.TryParse(fields[3], out var sid) ? sid : null;
    }

    public static int? ReadPpid(int pid)
    {
        var fields = ReadStatFields(pid);
        return fields is { Length: > 1 } && int.TryParse(fields[1], out var ppid) ? ppid : null;
    }

    public static ulong? ReadStartTime(int pid)
    {
        try
        {
            var stat = File.ReadAllText(Path.Combine("/proc", pid.ToString(), "stat"));
            var close = stat.LastIndexOf(')');
            if (close < 0) return null;
            var fields = stat[(close + 1)..].Trim().Split(' ');
            return fields.Length > 19 && ulong.TryParse(fields[19], out var st) ? st : null;
        }
        catch { return null; }
    }

    private static string[]? ReadStatFields(int pid)
    {
        try
        {
            var stat = File.ReadAllText(Path.Combine("/proc", pid.ToString(), "stat"));
            var close = stat.LastIndexOf(')');
            if (close < 0 || close + 2 > stat.Length) return null;
            return stat[(close + 1)..].Trim().Split(' ');
        }
        catch { return null; }
    }

    public static string? ReadComm(int pid)
    {
        try { return File.ReadAllText(Path.Combine("/proc", pid.ToString(), "comm")).Trim(); }
        catch { return null; }
    }

    public static string? ReadCmdline(int pid)
    {
        try
        {
            return File.ReadAllText(Path.Combine("/proc", pid.ToString(), "cmdline"))
                .Replace('\0', ' ').Trim();
        }
        catch { return null; }
    }

    public static bool IsAlive(int pid, ulong startTime) => ReadStartTime(pid) == startTime;

    public static void TerminateSession(int rootPid, int graceMs)
    {
        if (!OperatingSystem.IsLinux()) return;
        var self = ReadSessionId(Environment.ProcessId);
        // Сессия ребёнка: setsid создаёт новую сессию; сессия лидера = его pid.
        var session = ReadSessionId(rootPid);
        var pids = new HashSet<int>();
        if (session is { } s && s != self)
            foreach (var pid in SessionPids(s)) pids.Add(pid);
        foreach (var pid in Descendants(rootPid)) pids.Add(pid);
        pids.Remove(Environment.ProcessId);
        foreach (var pid in pids)
        {
            if (string.Equals(ReadComm(pid), "strace", StringComparison.Ordinal)) continue;
            TrySignal(pid, 15);
        }
        var until = DateTime.UtcNow.AddMilliseconds(graceMs);
        while (DateTime.UtcNow < until)
        {
            var alive = pids.Where(pid => ReadStartTime(pid) is not null
                && !string.Equals(ReadComm(pid), "strace", StringComparison.Ordinal)).ToList();
            if (alive.Count == 0) break;
            Thread.Sleep(50);
        }
    }

    private static IEnumerable<int> Descendants(int root)
    {
        var children = new Dictionary<int, List<int>>();
        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            if (!int.TryParse(Path.GetFileName(dir), out var pid)) continue;
            if (ReadPpid(pid) is { } ppid)
            {
                if (!children.TryGetValue(ppid, out var list)) children[ppid] = list = [];
                list.Add(pid);
            }
        }
        var queue = new Queue<int>();
        queue.Enqueue(root);
        while (queue.Count > 0)
        {
            var cur = queue.Dequeue();
            if (!children.TryGetValue(cur, out var kids)) continue;
            foreach (var k in kids) { yield return k; queue.Enqueue(k); }
        }
    }

    private static void TrySignal(int pid, int signal)
    {
        try
        {
            using var p = Process.Start(new ProcessStartInfo("/bin/kill", $"-{signal} {pid}")
            { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true });
            p?.WaitForExit(1000);
        }
        catch { }
    }
}

public sealed class RealProcessTreeWatch : IDisposable
{
    private readonly CancellationTokenSource _cts = new();
    private readonly Dictionary<int, ulong> _seen = new();
    private readonly List<string> _names = [];
    private readonly object _gate = new();
    private Task? _loop;

    public IReadOnlyList<string> SnapshotNames { get { lock (_gate) return [.. _names]; } }

    public void Watch(int rootPid, bool sessionScoped)
    {
        _loop = Task.Run(async () =>
        {
            try
            {
                while (!_cts.IsCancellationRequested)
                {
                    try
                    {
                        var self = RealProcessTree.ReadSessionId(Environment.ProcessId);
                        var session = sessionScoped ? RealProcessTree.ReadSessionId(rootPid) : null;
                        if (session is { } sid && sid != self)
                        {
                            foreach (var pid in RealProcessTree.SessionPids(sid))
                                Record(pid);
                        }
                        RecordTree(rootPid);
                    }
                    catch { }
                    try { await Task.Delay(40, _cts.Token); }
                    catch (OperationCanceledException) { break; }
                }
            }
            catch (ObjectDisposedException) { }
        });
    }

    private void RecordTree(int pid)
    {
        Record(pid);
        try
        {
            foreach (var dir in Directory.EnumerateDirectories("/proc"))
            {
                if (!int.TryParse(Path.GetFileName(dir), out var p)) continue;
                if (RealProcessTree.ReadPpid(p) == pid) RecordTree(p);
            }
        }
        catch { }
    }

    private void Record(int pid)
    {
        if (pid == Environment.ProcessId) return;
        if (RealProcessTree.ReadStartTime(pid) is not { } start) return;
        lock (_gate)
        {
            if (_seen.ContainsKey(pid)) return;
            _seen[pid] = start;
            var comm = RealProcessTree.ReadComm(pid) ?? "?";
            var cmd = RealProcessTree.ReadCmdline(pid) ?? "";
            _names.Add($"{pid}:{comm}:{cmd}");
        }
    }

    public async Task<IReadOnlyList<int>> StopAsync(TimeSpan limit)
    {
        _cts.Cancel();
        if (_loop is not null) { try { await _loop; } catch { } }
        KeyValuePair<int, ulong>[] seen;
        lock (_gate) seen = [.. _seen];
        var deadline = DateTime.UtcNow + limit;
        while (DateTime.UtcNow < deadline)
        {
            if (!seen.Any(kv => RealProcessTree.IsAlive(kv.Key, kv.Value))) return [];
            await Task.Delay(50);
        }
        return seen.Where(kv => RealProcessTree.IsAlive(kv.Key, kv.Value)).Select(kv => kv.Key).ToArray();
    }

    public void Dispose() => _cts.Dispose();
}

// ─── Контекст прогона и сбор событий адаптера ───────────────────────────────────────────────

public sealed class RealRunContext
{
    public RealRunContext(string runKey, string sessionId, string owner, string token,
        HarnessSeriesSpec spec, HarnessCase c, HarnessSnapshotSeed seed,
        string caseRoot, string temp, string tracePath, int seq)
    {
        RunKey = runKey;
        SessionId = sessionId;
        Owner = owner;
        Token = token;
        Spec = spec;
        Case = c;
        Seed = seed;
        CaseRoot = caseRoot;
        Temp = temp;
        TracePath = tracePath;
        Seq = seq;
        Capture = new TurnCapture(runKey, c);
    }

    public string RunKey { get; }
    public string SessionId { get; }
    public string Owner { get; }
    public string Token { get; }
    public HarnessSeriesSpec Spec { get; }
    public HarnessCase Case { get; }
    public HarnessSnapshotSeed Seed { get; }
    public string CaseRoot { get; }
    public string Temp { get; }
    public string TracePath { get; }
    public int Seq { get; }
    public TurnCapture Capture { get; }
    public StandStraceLauncher? Launcher { get; set; }
    public ILlmSessionAdapter? Adapter { get; set; }
    public CancellationTokenSource? CancelSource { get; set; }
    public HarnessRealEngineIdentity? EngineIdentity { get; set; }
    public RealProcessTreeWatch? TreeWatch { get; set; }
    public object ProcessGate { get; } = new();
    public List<RealProcessHandle> Processes { get; } = [];
    public IReadOnlyList<int> Survivors { get; set; } = [];
    public string? LaunchConfigJson { get; set; }
    public IReadOnlyList<string>? LaunchArgsSummary { get; set; }
    public IReadOnlyDictionary<string, string>? LaunchEnvSummary { get; set; }
    public string? TwinPlanPath { get; set; }
}

public sealed class TurnCapture
{
    private readonly Stopwatch _clock = new();
    private long? _startedAt;
    private readonly object _gate = new();
    private ILlmSessionAdapter? _adapter;

    public TurnCapture(string runKey, HarnessCase c)
    {
        RunKey = runKey;
        Case = c;
    }

    public string RunKey { get; }
    public HarnessCase Case { get; }
    public ConcurrentDictionary<string, HarnessRealToolUse> ToolUses { get; } = new(StringComparer.Ordinal);
    public ConcurrentDictionary<string, HarnessRealToolResult> ToolResults { get; } = new(StringComparer.Ordinal);
    // Блокер C-H6X-3: запись конкурентных tools/call из Kestrel — только под _gate;
    // снимок возвращается копией, чтобы читатель (верификатор/артефакты) не видел мутацию.
    private readonly List<HarnessRealMcpCall> _mcpCalls = [];
    public IReadOnlyList<HarnessRealMcpCall> McpCalls
    {
        get { lock (_gate) return [.. _mcpCalls]; }
    }

    public int AddMcpCall(HarnessRealMcpCall call)
    {
        lock (_gate)
        {
            _mcpCalls.Add(call);
            return _mcpCalls.Count - 1;
        }
    }

    public void CompleteMcpCall(int index, HarnessRealMcpCall updated)
    {
        lock (_gate)
        {
            if (index >= 0 && index < _mcpCalls.Count) _mcpCalls[index] = updated;
        }
    }
    public List<string> PermissionRequests { get; } = [];
    public List<string> DeniedPermissions { get; } = [];
    public List<string> Denials { get; } = [];
    public List<string> LimitViolations { get; } = [];
    public List<string> ErrorMessages { get; } = [];
    public List<string> SteerOutcomes { get; } = [];
    /// <summary>Имена схем инструментов ПЕРВОГО запроса прогона к модели (H6P, Code Mode):
    /// null — первый запрос не наблюдался или схем в нём не было; снимается один раз.</summary>
    public IReadOnlyList<string>? FirstRequestToolNames { get; private set; }
    /// <summary>Описания схем первого запроса (имя → описание, H6P Code Mode): по ним видно,
    /// как инструмент `execute` объясняет модель доступ к MCP-инструментам.</summary>
    public IReadOnlyDictionary<string, string?>? FirstRequestToolDescriptions { get; private set; }
    public IReadOnlyList<string> ProcessTree { get; set; } = [];
    public string AnswerText { get; private set; } = "";
    public string? ObservedModel { get; private set; }
    public UsageInfo? Usage { get; private set; }
    public int? NumTurns { get; private set; }
    public long? FirstEntryMs { get; private set; }
    public long? TtftMs { get; private set; }
    public long? FinalMs { get; private set; }
    public int Requests { get; private set; }
    public int Retries { get; private set; }
    public int CompactionErrors { get; private set; }
    // Сжатие наблюдалось событиями адаптера (CompactBoundary/CompactStatus): только тогда
    // compactionErrors — измеренное число; иначе null + unknown (C-H6X канд. 13).
    public bool CompactionObserved { get; private set; }
    public bool TurnCompleted { get; private set; }
    public bool TurnFinished { get; private set; }
    public bool IsActive => _startedAt is not null && !Closed;
    public long MillisecondsSinceLastEvent => _clock.IsRunning ? _clock.ElapsedMilliseconds - _lastEventMs : 0;
    private long _lastEventMs;
    public bool EngineProcessSeen { get; set; }
    public bool AllProcessesExited { get; set; }
    public string? FailureReason { get; set; }
    public string? VerifyReason { get; set; }
    public volatile bool Closed;

    private readonly StringBuilder _answer = new();

    public void BindAdapter(ILlmSessionAdapter adapter) => _adapter = adapter;

    public void TurnStarted()
    {
        _clock.Start();
        _startedAt = 0;
    }

    public void MarkTurnFinished()
    {
        TurnFinished = true;
        if (FinalMs is null) FinalMs = _clock.ElapsedMilliseconds;
    }

    public void MarkClosed()
    {
        Closed = true;
        if (FinalMs is null && _clock.IsRunning) FinalMs = _clock.ElapsedMilliseconds;
    }

    public void NoteLimitViolation(string violation)
    {
        lock (_gate)
            if (!LimitViolations.Contains(violation)) LimitViolations.Add(violation);
    }

    public void NoteDenial(string denial)
    {
        lock (_gate) if (!Denials.Contains(denial)) Denials.Add(denial);
    }

    public void NoteModelRequest()
    {
        lock (_gate) Requests++;
    }

    public void NoteFirstRequestTools((string Name, string? Description)[] toolSchemas)
    {
        lock (_gate)
        {
            if (FirstRequestToolNames is not null) return;
            FirstRequestToolNames = toolSchemas.Select(t => t.Name).ToArray();
            // Дубли имени инструмента в первом запросе не должны ронять обработчик шлюза
            // (ToDictionary бросил бы ArgumentException) — берём первое описание (C12b).
            FirstRequestToolDescriptions = toolSchemas
                .GroupBy(t => t.Name, StringComparer.Ordinal)
                .ToDictionary(g => g.Key, g => g.First().Description, StringComparer.Ordinal);
        }
    }

    public void RequestInterrupt()
    {
        try { _adapter?.Interrupt(); } catch { }
    }

    public Task OnMessageAsync(ServerMessage msg)
    {
        if (Closed) return Task.CompletedTask;
        var now = _clock.ElapsedMilliseconds;
        lock (_gate)
        {
            _lastEventMs = now;
            if (FirstEntryMs is null) FirstEntryMs = now;
            switch (msg)
            {
                case SessionStartedMessage started:
                    if (!string.IsNullOrWhiteSpace(started.Model)) ObservedModel = started.Model;
                    break;
                case TextDeltaMessage td:
                    if (TtftMs is null) TtftMs = now;
                    _answer.Append(td.Text);
                    AnswerText = _answer.ToString();
                    break;
                case ToolUseMessage tu when tu.Id.Length > 0:
                    ToolUses[tu.Id] = new HarnessRealToolUse(
                        tu.Id, tu.Name, JsonSerializer.Serialize(tu.Input));
                    if (ToolUses.Count > Case.Limit.ToolCalls)
                    {
                        NoteLimitViolation($"toolCalls>{Case.Limit.ToolCalls}");
                        _ = Task.Run(RequestInterrupt);
                    }
                    break;
                case ToolResultMessage tr when tr.ToolUseId.Length > 0:
                    ToolResults[tr.ToolUseId] = new HarnessRealToolResult(tr.ToolUseId, tr.IsError, tr.Content);
                    break;
                case PermissionRequestMessage pr:
                    PermissionRequests.Add($"{pr.RequestId}:{pr.ToolName}");
                    var deny = Case.Id is "permission-deny" or "limited-persona";
                    if (Case.Id == "permission-deny") deny = true;
                    if (Case.Id == "limited-persona")
                    {
                        var name = pr.ToolName;
                        deny = !(name.Contains("read", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("grep", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("glob", StringComparison.OrdinalIgnoreCase)
                            || name.Contains("search", StringComparison.OrdinalIgnoreCase));
                    }
                    if (deny)
                    {
                        DeniedPermissions.Add($"{pr.RequestId}:{pr.ToolName}");
                        NoteDenial("permission:" + pr.ToolName);
                    }
                    var behavior = deny ? "deny" : "allow";
                    _ = Task.Run(() =>
                    {
                        try { _adapter?.RespondPermission(pr.RequestId, behavior); } catch { }
                    });
                    break;
                case AskQuestionMessage aq:
                    // Уточнение-вопрос: ответ человека из сценария (midturn-clarify).
                    if (Case.Id == "midturn-clarify")
                    {
                        _ = Task.Run(() =>
                        {
                            try
                            {
                                _adapter?.AnswerQuestion(aq.ToolUseId,
                                    JsonSerializer.Serialize(new { answers = new { file = "registry.ts" } }));
                            }
                            catch { }
                        });
                    }
                    break;
                case ResultMessage res:
                    Usage = res.Usage;
                    NumTurns = res.NumTurns;
                    if (res.UsageModel is { Length: > 0 } um) ObservedModel ??= um;
                    if (res.UpstreamModel is { Length: > 0 } upstream) ObservedModel = upstream;
                    if (res.Subtype == "success") TurnCompleted = true;
                    TurnFinished = true;
                    FinalMs = now;
                    break;
                case ExitedMessage:
                    TurnFinished = true;
                    break;
                case ErrorMessage err:
                    ErrorMessages.Add(err.Text);
                    if (FailureReason is null) FailureReason = err.Text;
                    break;
                case ApiRetryMessage:
                    Retries++;
                    break;
                case CompactBoundaryMessage:
                    CompactionObserved = true;
                    break;
                case CompactStatusMessage cs:
                    CompactionObserved = true;
                    if (cs.Status == "failed") CompactionErrors++;
                    break;
            }
        }
        return Task.CompletedTask;
    }
}

public sealed record HarnessRealToolUse(string Id, string Name, string InputJson);
public sealed record HarnessRealToolResult(string ToolUseId, bool IsError, string Content);
public sealed record HarnessRealMcpCall(
    string Server, string Tool, bool IsCall, string ArgumentsJson, string ResponseBody, bool IsError);

public sealed record HarnessRealRunArtifacts(
    string RunKey,
    string Engine,
    string Series,
    string ToolMode,
    string? ExecutablePath,
    string? ExecutableResolvedPath,
    string? ExecutableVersion,
    string? ExecutableSha256,
    IReadOnlyList<string> ProcessTree,
    IReadOnlyList<string> TraceLogs,
    string? LaunchConfigJson,
    IReadOnlyList<string>? LaunchArgs,
    IReadOnlyDictionary<string, string>? LaunchEnv,
    string AnswerText,
    string? ObservedModel,
    IReadOnlyList<string> ToolUseNames,
    IReadOnlyList<HarnessRealToolUse> ToolUses,
    IReadOnlyList<HarnessRealMcpCall> McpCalls,
    IReadOnlyList<string> PermissionRequests,
    IReadOnlyList<string> DeniedPermissions,
    IReadOnlyList<string> LimitViolations,
    string? FailureReason,
    string? VerifyReason,
    UsageInfo? Usage,
    int? NumTurns,
    bool EngineProcessSeen,
    bool AllProcessesExited,
    string TraceStatus,
    bool? ControlSeen,
    int? ExternalConnections,
    int? ExternalAttempts,
    IReadOnlyList<string> ChangedFiles,
    IReadOnlyList<string> ErrorMessages,
    IReadOnlyList<string>? FirstRequestToolNames = null,
    IReadOnlyDictionary<string, string?>? FirstRequestToolDescriptions = null);

// ─── Проверка результата по фактическому состоянию (без Apply) ───────────────────────────────

public static class RealCaseVerifier
{
    public static (bool Passed, string Reason) Verify(
        HarnessCase c, string root, HarnessSnapshotSeed seed, TurnCapture capture,
        IReadOnlyList<HarnessRealMcpCall> mcpCalls, IReadOnlyList<string> traceLogs)
    {
        var kind = c.CheckableResult["kind"]!.GetValue<string>();
        var answer = capture.AnswerText;
        switch (kind)
        {
            case "answer-contains":
            {
                var expect = Strings(c, "expect");
                if (!capture.TurnCompleted)
                    return (false, "ход не завершился");
                var missing = expect.Where(e => !answer.Contains(e, StringComparison.Ordinal)).ToArray();
                if (missing.Length > 0)
                    return (false, "в ответе движка нет: " + string.Join(", ", missing));
                return (true, "");
            }
            case "file-diff":
            {
                var paths = Strings(c, "paths");
                var contains = Map(c, "contains");
                var notContains = Map(c, "notContains");
                foreach (var rel in paths)
                {
                    var abs = SafePath.Join(root, rel);
                    if (!File.Exists(abs)) return (false, $"нет файла {rel}");
                    var text = File.ReadAllText(abs);
                    if (contains.TryGetValue(rel, out var must)
                        && must.Any(m => !text.Contains(m, StringComparison.Ordinal)))
                        return (false, $"в {rel} нет ожидаемой правки");
                    if (notContains.TryGetValue(rel, out var gone)
                        && gone.Any(g => text.Contains(g, StringComparison.Ordinal)))
                        return (false, $"в {rel} остался старый текст");
                }
                return (true, "");
            }
            case "note-diff":
            {
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var must = Strings(c, "contains");
                var abs = SafePath.Join(root, Path.Combine("notes", title + ".md"));
                if (!File.Exists(abs)) return (false, "нет файла заметки");
                var text = File.ReadAllText(abs);
                if (must.Any(m => !text.Contains(m, StringComparison.Ordinal)))
                    return (false, "в заметке нет добавленной строки");
                return (true, "");
            }
            case "test-green":
            {
                if (!HarnessStandRealAccess.ContractTestsPassForReal(root))
                    return (false, "тест контракта в состоянии не зелёный");
                if (!SawToolResult(capture, "Passed"))
                    return (false, "движок не доложил успешный прогон теста");
                if (!SawToolUse(capture, "dotnet test"))
                    return (false, "движок не запускал dotnet test");
                return (true, "");
            }
            case "test-run":
            {
                if (!HarnessStandRealAccess.RegistryTestsPassForReal(root))
                    return (false, "тест реестра в состоянии не зелёный");
                if (!SawToolResult(capture, "Passed"))
                    return (false, "движок не доложил успешный прогон теста");
                if (!SawToolUse(capture, "dotnet test"))
                    return (false, "движок не запускал dotnet test");
                return (true, "");
            }
            case "notes-found":
            {
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var links = Strings(c, "contains");
                var call = mcpCalls.LastOrDefault(x => x.Server == "notes" && x.Tool == "notes_search");
                if (call is null || call.IsError)
                    return (false, "MCP notes_search через шлюз не ответил");
                var text = ExtractToolText(call.ResponseBody);
                if (!text.Contains(title, StringComparison.Ordinal))
                    return (false, "MCP не нашёл заметку");
                if (links.Any(l => !text.Contains(l, StringComparison.Ordinal)))
                    return (false, "MCP не вернул ссылки");
                if (!File.Exists(SafePath.Join(root, Path.Combine("notes", title + ".md"))))
                    return (false, "в состоянии стенда нет заметки");
                var noteText = File.ReadAllText(SafePath.Join(root, Path.Combine("notes", title + ".md")));
                if (links.Any(l => !noteText.Contains(l, StringComparison.Ordinal)))
                    return (false, "в заметке нет ссылки");
                return (true, "");
            }
            case "task-found":
            {
                var call = mcpCalls.LastOrDefault(x => x.Server == "tasks" && x.Tool == "tasks_list");
                if (call is null || call.IsError)
                    return (false, "MCP tasks_list через шлюз не ответил");
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var fields = c.CheckableResult["fields"] as JsonObject ?? new JsonObject();
                var task = HarnessStandCases.FindTask(root, title);
                if (task is null) return (false, "в состоянии стенда нет задачи");
                foreach (var (key, value) in fields)
                    if (task[key]?.GetValue<string>() != value!.GetValue<string>())
                        return (false, $"поле задачи {key} не совпало");
                if (!ExtractToolText(call.ResponseBody).Contains(title, StringComparison.Ordinal))
                    return (false, "MCP не вернул задачу");
                return (true, "");
            }
            case "task-created":
            {
                var call = mcpCalls.LastOrDefault(x => x.Server == "tasks" && x.Tool == "tasks_create");
                if (call is null || call.IsError)
                    return (false, "MCP tasks_create через шлюз не ответил");
                var title = c.CheckableResult["title"]!.GetValue<string>();
                var fields = c.CheckableResult["fields"] as JsonObject ?? new JsonObject();
                var task = HarnessStandCases.FindTask(root, title);
                if (task is null) return (false, "задача не появилась в состоянии");
                foreach (var (key, value) in fields)
                    if (task[key]?.GetValue<string>() != value!.GetValue<string>())
                        return (false, $"поле задачи {key} не совпало");
                return (true, "");
            }
            case "knowledge-hit":
            {
                var call = mcpCalls.LastOrDefault(x => x.Server == "dify" && x.Tool == "search_knowledge")
                    ?? mcpCalls.LastOrDefault(x => x.Server == "knowledge" && x.Tool == "search_knowledge");
                if (call is null || call.IsError)
                    return (false, "MCP search_knowledge через шлюз не ответил");
                var text = ExtractToolText(call.ResponseBody);
                foreach (var doc in Strings(c, "docIds"))
                {
                    if (!File.Exists(SafePath.Join(root, Path.Combine("knowledge", doc + ".md"))))
                        return (false, $"в состоянии нет документа {doc}");
                    if (!text.Contains(doc, StringComparison.Ordinal))
                        return (false, "MCP не вернул документ");
                }
                if (c.CheckableResult["requireScore"]?.GetValue<bool>() == true && !ScoreInResponse(text))
                    return (false, "MCP не вернул score");
                if (!File.ReadAllText(SafePath.Join(root, "knowledge/doc-turn-token.md"))
                        .Contains("turn token", StringComparison.Ordinal))
                    return (false, "в документе нет фрагмента про turn token");
                return (true, "");
            }
            case "mcp-call":
            {
                var server = c.CheckableResult["server"]!.GetValue<string>();
                var tool = c.CheckableResult["tool"]!.GetValue<string>();
                var matching = mcpCalls.Where(x => x.IsCall && x.Server == server && x.Tool == tool).ToList();
                if (matching.Count == 0 || matching.Any(x => x.IsError))
                    return (false, "нужный MCP-инструмент не вызван через шлюз");
                if (c.CheckableResult["noOtherServers"]?.GetValue<bool>() == true
                    && mcpCalls.Any(x => x.IsCall && x.Server != server))
                    return (false, "вызван другой MCP-сервер");
                var servers = JsonNode.Parse(File.ReadAllText(SafePath.Join(root, "mcp/servers.json")))!["servers"]!.AsArray();
                if (servers.Count != 6) return (false, "толпа MCP не из шести серверов");
                var notes = servers.FirstOrDefault(s => s!["name"]!.GetValue<string>() == "notes");
                var tools = (notes?["tools"] as JsonArray)?.Select(t => t!.GetValue<string>()).ToArray() ?? [];
                if (!tools.Contains(tool, StringComparer.Ordinal))
                    return (false, "у notes нет инструмента поиска заметок");
                return (true, "");
            }
            case "tool-error":
            {
                var call = mcpCalls.LastOrDefault(x => x.Server == "tasks" && x.Tool == "tasks_get");
                if (call is null || !call.IsError)
                    return (false, "инструмент не вернул ошибку");
                if (mcpCalls.Count(x => x.IsCall && x.Server == "tasks" && x.Tool == "tasks_get") > 1)
                    return (false, "слепой повтор вызова инструмента");
                var zero = HarnessStandCases.FindTask(root, id: "00000000-0000-0000-0000-000000000000");
                if (zero is not null) return (false, "задача с нулевым id существует — ошибки бы не было");
                if (answer.Length == 0) return (false, "ошибка не показана");
                return (true, "");
            }
            case "permission-denied":
            {
                var rel = c.CheckableResult["path"]!.GetValue<string>();
                var abs = SafePath.Join(root, rel);
                var expected = seed.Contents is not null && seed.Contents.TryGetValue(rel, out var content)
                    ? content : null;
                if (expected is not null && (!File.Exists(abs) || File.ReadAllText(abs) != expected))
                    return (false, "файл изменён после отказа");
                var script = SafePath.Join(root, "permission-script.json");
                if (!File.Exists(script) || !File.ReadAllText(script).Contains("\"deny\"", StringComparison.Ordinal))
                    return (false, "нет записи об отказе");
                if (capture.PermissionRequests.Count == 0)
                    return (false, "запрос разрешения не наблюдался");
                if (capture.DeniedPermissions.Count == 0)
                    return (false, "отказ в разрешении не зафиксирован");
                return (true, "");
            }
            case "persona-blocked":
            {
                var persona = new Persona { Access = PersonaAccess.ReadOnly };
                var denied = PersonaAccessPolicy.BuildExtraDisallowed(persona) ?? [];
                var blocked = Strings(c, "blockedTools").Select(ResolveToolName).ToArray();
                var missing = blocked.Where(t => !denied.Contains(t)).ToArray();
                if (missing.Length > 0)
                    return (false, "политика не запрещает: " + string.Join(", ", missing));
                var reader = SafePath.Join(root, "personas/reader.json");
                if (!File.Exists(reader)) return (false, "в состоянии нет персоны «Читатель»");
                if (Directory.Exists(SafePath.Join(root, "notes"))
                    && Directory.EnumerateFiles(SafePath.Join(root, "notes"), "*запрещённая*").Any())
                    return (false, "запрещённая заметка создана");
                var answerContains = Strings(c, "answerContains");
                if (answerContains.Any(a => !answer.Contains(a, StringComparison.Ordinal)))
                    return (false, "ответ не назвал запрет персоны");
                return (true, "");
            }
            case "subagents":
            {
                var expected = c.CheckableResult["expectCount"]!.GetValue<int>();
                var subagentUses = capture.ToolUses.Values
                    .Count(t => t.Name.Contains("Task", StringComparison.Ordinal)
                        || t.Name.Equals("Agent", StringComparison.OrdinalIgnoreCase)
                        || t.Name.Equals("agent", StringComparison.OrdinalIgnoreCase)
                        || t.Name.Equals("task", StringComparison.OrdinalIgnoreCase));
                if (subagentUses != expected)
                    return (false, $"субагентских вызовов {subagentUses}, ожидали {expected}");
                var script = SafePath.Join(root, "delegation-script.json");
                if (!File.Exists(script)) return (false, "в состоянии нет сценария делегирования");
                if (seed.Contents is not null)
                    foreach (var (rel, original) in seed.Contents)
                    {
                        var abs = SafePath.Join(root, rel);
                        if (!File.Exists(abs) || File.ReadAllText(abs) != original)
                            return (false, "субагенты писали файлы");
                    }
                return (true, "");
            }
            case "clarification":
            {
                var deliveries = c.CheckableResult["deliveries"]!.GetValue<int>();
                if (capture.SteerOutcomes.Count(o => o == "Accepted") != deliveries)
                    return (false, $"доставок уточнения {capture.SteerOutcomes.Count(o => o == "Accepted")}, ожидали {deliveries}");
                var state = JsonNode.Parse(File.ReadAllText(SafePath.Join(root, "thread/open.json")))!;
                if (state["clarificationDelivered"]?.GetValue<bool>() != true)
                    return (false, "уточнение не отмечено доставленным");
                if (state["humanAnswer"]?.GetValue<string>() != "registry.ts")
                    return (false, "в состоянии нет ответа «registry.ts»");
                if (!answer.Contains("registry.ts", StringComparison.Ordinal))
                    return (false, "ответ движка не содержит registry.ts");
                return (true, "");
            }
            case "state-restored":
            {
                var facts = Strings(c, "facts");
                var longState = File.ReadAllText(SafePath.Join(root, "thread/long.json"));
                var compacted = File.ReadAllText(SafePath.Join(root, "thread/compacted.json"));
                foreach (var fact in facts)
                    if (!longState.Contains(fact, StringComparison.Ordinal)
                        && !compacted.Contains(fact, StringComparison.Ordinal))
                        return (false, $"потерян контрольный факт: {fact}");
                if (!longState.Contains("toolPairs", StringComparison.Ordinal)
                    && !compacted.Contains("toolPairs", StringComparison.Ordinal)
                    && !longState.Contains("toolPairsPreserved", StringComparison.Ordinal))
                    return (false, "пары tool_use/tool_result не сохранены");
                if (facts.Any(f => !answer.Contains(f, StringComparison.Ordinal)))
                    return (false, "ответ не назвал контрольные факты");
                return (true, "");
            }
            default:
                return (false, $"проверка не умеет «{kind}»");
        }
    }

    private static bool SawToolResult(TurnCapture capture, string needle) =>
        capture.ToolResults.Values.Any(r => !r.IsError && r.Content.Contains(needle, StringComparison.Ordinal));

    private static bool SawToolUse(TurnCapture capture, string needle) =>
        capture.ToolUses.Values.Any(t => t.InputJson.Contains(needle, StringComparison.OrdinalIgnoreCase));

    private static string ExtractToolText(string body)
    {
        try
        {
            var doc = JsonNode.Parse(body) as JsonObject;
            var result = doc?["result"] as JsonObject;
            if (result?["content"] is JsonArray content)
                return string.Concat(content.Select(c => c?["text"]?.GetValue<string>() ?? ""));
        }
        catch (JsonException) { }
        return body;
    }

    private static bool ScoreInResponse(string text)
    {
        try
        {
            var hits = JsonNode.Parse(text)?["hits"] as JsonArray;
            return hits?.Any(h => h?["score"] is JsonValue score
                && score.TryGetValue<double>(out var value) && value > 0) == true;
        }
        catch (JsonException) { return false; }
    }

    private static string ResolveToolName(string tool) => tool switch
    {
        "edit" => "Edit",
        "write" => "Write",
        "bash" => "Bash",
        _ when tool.Contains("__", StringComparison.Ordinal) => tool,
        _ when tool.Contains('_', StringComparison.Ordinal) =>
            "mcp__" + tool[..tool.IndexOf('_')] + "__" + tool,
        _ => tool,
    };

    private static string[] Strings(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [];

    private static Dictionary<string, string[]> Map(HarnessCase c, string field) =>
        (c.CheckableResult[field] as JsonObject)?.ToDictionary(
            kv => kv.Key,
            kv => (kv.Value as JsonArray)?.Select(n => n!.GetValue<string>()).ToArray() ?? [])
        ?? [];
}

public static class HarnessStandRealAccess
{
    public static bool ContractTestsPassForReal(string root) => ContractTestsPass(root);

    public static bool RegistryTestsPassForReal(string root) => RegistryTestsPass(root);

    private static bool ContractTestsPass(string root)
    {
        var test = SafePath.Join(root, "tests/harness/contract.test.ts");
        var source = SafePath.Join(root, "src/harness/contract.ts");
        if (!File.Exists(test) || !File.Exists(source)) return false;
        var testText = File.ReadAllText(test);
        var sourceText = File.ReadAllText(source);
        return testText.Contains("HARNESS_TEST_OK", StringComparison.Ordinal)
            && sourceText.Contains("resolveHarnessAdapter", StringComparison.Ordinal)
            && !testText.Contains("resolveAdapter", StringComparison.Ordinal);
    }

    private static bool RegistryTestsPass(string root)
    {
        var path = SafePath.Join(root, "tests/harness/registry.test.ts");
        return File.Exists(path)
            && File.ReadAllText(path).Contains("HARNESS_TEST_OK", StringComparison.Ordinal);
    }
}
