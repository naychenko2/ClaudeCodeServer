using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Сквозной сторож правки ClaudeSession.cs:2376 — флаг --effort должен ставиться и при
// пустом Session.Effort, если у провайдера модели есть SupportedEfforts. До правки условие
// `if (!string.IsNullOrWhiteSpace(Info.Effort))` пропускало пустой случай, CLI подставлял
// дефолт «high» → 400 на qwen3.8-27b через vLLM (прод 20260905-014747).
//
// По образцу ClaudeSessionProxyBypassEnvTests: поднимаем ClaudeSession с фейковым
// лаунчером, который вместо CLI запускает cmd/sh-сон и захватывает spec.Args —
// реальный набор флагов, уходящих в процесс хода.
public class ClaudeSessionEffortArgsTests : IDisposable
{
    private const string LocalModelId = "qwen3.8-27b";
    private readonly List<Process> _processes = [];

    // Реестр с двумя провайдерами: локальный vLLM с SupportedEfforts=["low"] и облачный
    // deepseek без SupportedEfforts — на нём же проверяется, что поведение непричастных
    // ходов не изменилось.
    private static LlmProviderRegistry LocalProviders() => new(Helpers.TestConfig.Build(
        new Dictionary<string, string?>
        {
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:18020",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:SupportedEfforts:0"] = "low",
            ["LlmProviders:local-qwen:Models:0:Id"] = LocalModelId,
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.deepseek.com/anthropic",
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-v4-pro",
        }));

    public void Dispose()
    {
        foreach (var p in _processes)
        {
            try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
            ProcessTestCleanup.SafeDispose(p); // Process.Close гонится с уборкой сессии
        }
    }

    // «CLI», который стартовал и молчит: захватывает args реального хода, реальную команду
    // подменяет сном. Отдельный лаунчер ради сборки args — ClaudeSessionProxyBypassEnvTests
    // собирает только env и не покрывает нашу регрессию.
    private sealed class ArgsCapturingLauncher(List<Process> processes, TaskCompletionSource started,
        bool sandboxed) : IProcessLauncher
    {
        public IReadOnlyList<string>? CapturedArgs { get; private set; }
        public bool IsSandboxed => sandboxed;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Process Start(ProcessSpec spec)
        {
            CapturedArgs = spec.Args?.ToArray();

            var fake = new ProcessSpec
            {
                FileName = OperatingSystem.IsWindows() ? "cmd.exe" : "/bin/sh",
                Args = OperatingSystem.IsWindows()
                    ? ["/c", "ping -n 120 127.0.0.1 >nul"]
                    : ["-c", "exec sleep 120"],
                WorkingDirectory = spec.WorkingDirectory,
                StdioEncoding = spec.StdioEncoding,
                EnableRaisingEvents = spec.EnableRaisingEvents,
                RedirectStdin = spec.RedirectStdin,
                Track = false, // тестовый процесс: в реестр боевых PID его не пишем
            };
            var process = LocalProcessRunner.Instance.Start(fake);
            lock (processes) processes.Add(process);
            started.TrySetResult();
            return process;
        }

                public int EstimateCommandLineLength(ProcessSpec spec)
        {
            // Заглушка для фейков: тесты, которые гоняют ClaudeSession.ApplyBudget,
            // нуждаются в числовом ответе, но не в точной семантике раннера (её
            // проверяет DockerProcessRunnerCmdlineEstimationTests на реальном раннере).
            // Считаем FileName + args через TurnPromptAssembler.ArgCost — та же формула,
            // что в LocalProcessRunner.EstimateCommandLineLength, без RawArguments.
            var total = (spec.FileName ?? string.Empty).Length;
            foreach (var a in spec.Args) total += TurnPromptAssembler.ArgCost(a);
            return total;
        }
        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); }
            catch { /* уже мёртв */ }
        }
    }

    private async Task<IReadOnlyList<string>?> RunTurnAsync(string model,
        string? effort = null, LlmProviderRegistry? providers = null,
        Func<PersonaAgentsContext?>? personaAgents = null,
        Action<IReadOnlyList<string>>? inspectArgs = null,
        Action<ClaudeSession>? inspectSession = null)
    {
        var exited = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var root = Path.Combine(Path.GetTempPath(), "ccs-effort-args-tests");
        Directory.CreateDirectory(root);

        var launcher = new ArgsCapturingLauncher(_processes, started, sandboxed: false);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m =>
            {
                if (m is ExitedMessage) exited.TrySetResult();
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            WidgetsMcp: new WidgetsMcpContext("http://localhost:5999", () => "tok", UseHttp: false),
            PersonaAgentsProvider: personaAgents,
            HttpMcpActive: false,
            HttpMcpEnabledProvider: null,
            Launcher: launcher);
        var session = new ClaudeSession(new Session { Model = model, Effort = effort }, context,
            providers: providers);

        try
        {
            await session.SendMessageAsync("тестовый ход");
            var done = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().Be(started.Task, "процесс хода обязан стартовать");
            launcher.CapturedArgs.Should().NotBeNull("args хода собираются до запуска процесса");
            // Снимок до убийства процесса: финализация убитого хода удаляет temp-файл --agents.
            // Сюда же попадает пара усилия: BuildArgs уже отработал, GetStartTimings читает её.
            inspectArgs?.Invoke(launcher.CapturedArgs!);
            inspectSession?.Invoke(session);

            Process cli;
            lock (_processes) cli = _processes[^1];
            cli.Kill();
            await Task.WhenAny(exited.Task, Task.Delay(TimeSpan.FromSeconds(30)));
            return launcher.CapturedArgs;
        }
        finally
        {
            // Info.Effort задан — единственный путь через него в ClaudeSession; на фейке
            // никаких переменных окружения не выставляли, сбрасывать нечего.
        }
    }

    /// <summary>
    /// Блокер боевой секции local-qwen, сквозной: ход на локальной модели при пустом
    /// Session.Effort уносит флаг --effort low (самый лёгкий из SupportedEfforts). До правки
    /// условие пропускало пустой случай, CLI подставлял дефолт «high» → 400 на vLLM.
    /// </summary>
    [Fact]
    public async Task ХодНаЛокальномПровайдере_ПустойEffort_СтавитLow()
    {
        var args = await RunTurnAsync(LocalModelId, effort: null, providers: LocalProviders());

        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--effort");
        idx.Should().BeGreaterOrEqualTo(0, "у локального провайдера с SupportedEfforts флаг должен уйти");
        idx.Should().BeLessThan(arr.Length - 1, "за флагом должно следовать значение");
        arr[idx + 1].Should().Be("low", "единственный поддерживаемый уровень — low");
    }

    /// <summary>
    /// Обратная сторона той же правки: облачный провайдер без SupportedEfforts при пустом
    /// Session.Effort флага не получает — поведение непричастных ходов не изменилось,
    /// лишний --effort у DeepSeek/cli/cli-эквивалента ничего бы не сломал, но зачем.
    /// </summary>
    [Fact]
    [Trait("Category", "Slow")]
    public async Task ХодНаОблачномПровайдере_ПустойEffort_ФлагаНет()
    {
        var args = await RunTurnAsync("deepseek-v4-pro", effort: null, providers: LocalProviders());

        args!.Should().NotContain("--effort", "fail-open: пусть CLI берёт свой дефолт");
    }

    /// <summary>
    /// Родной Claude (модель не резолвится ни в какого провайдера) при пустом
    /// Session.Effort — флага нет. Прежнее поведение сохраняется.
    /// </summary>
    [Fact]
    public async Task ХодНаРодномClaude_ПустойEffort_ФлагаНет()
    {
        var args = await RunTurnAsync("", effort: null, providers: LocalProviders());

        args!.Should().NotContain("--effort");
    }

    /// <summary>
    /// Защита от регресса: подмена неподдерживаемого уровня по-прежнему работает
    /// (EffortFor остаётся единой точкой подмены и для непустого Session.Effort).
    /// </summary>
    [Fact]
    public async Task ХодНаЛокальном_НепустойEffortHigh_СтавитLow()
    {
        var args = await RunTurnAsync(LocalModelId, effort: "high", providers: LocalProviders());

        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--effort");
        idx.Should().BeGreaterOrEqualTo(0);
        arr[idx + 1].Should().Be("low", "high не поддерживается — ближайший снизу low");
    }

    /// <summary>
    /// B2 (карточка 348c6d65): пара «что запросили × что ушло в --effort» фиксируется в замерах
    /// старта хода — единственный след подмены EffortFor, сырой Session.Effort её не доказывает.
    /// Запрошен «high» у провайдера с SupportedEfforts=["low"]: applied=low, ровно как в args.
    /// Мутация «писать в applied запрошенное» обязана здесь покраснеть.
    /// </summary>
    [Fact]
    public async Task ЗамерыСтарта_НесутЗапрошенноеИПрименённоеУсилие()
    {
        TurnStartTimings? timings = null;
        await RunTurnAsync(LocalModelId, effort: "high", providers: LocalProviders(),
            inspectSession: s => timings = s.GetStartTimings());

        timings!.EffortRequested.Should().Be("high", "сырое Session.Effort доезжает без подмены");
        timings.EffortApplied.Should().Be("low", "в --effort ушёл ближайший поддерживаемый уровень");
    }

    /// <summary>
    /// B2, критерий c1: провайдер без SupportedEfforts/EffortMap получает запрошенное «xhigh»
    /// как есть — EffortRequested = EffortApplied = xhigh, подмены нет, оба поля заполнены.
    /// </summary>
    [Fact]
    public async Task ЗамерыСтарта_ПровайдерБезПодмены_ЗапрошенноеРавноПрименённому()
    {
        TurnStartTimings? timings = null;
        var args = await RunTurnAsync("deepseek-v4-pro", effort: "xhigh", providers: LocalProviders(),
            inspectSession: s => timings = s.GetStartTimings());

        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--effort");
        idx.Should().BeGreaterOrEqualTo(0, "провайдер без SupportedEfforts — fail-open, флаг ставится");
        arr[idx + 1].Should().Be("xhigh", "EffortFor вернул запрошенное как есть");
        timings!.EffortRequested.Should().Be("xhigh");
        timings.EffortApplied.Should().Be("xhigh");
    }

    /// <summary>
    /// B2, критерий c2: EffortMap {high→low} — в замеры едут ОБА значения: запрошенное «high»
    /// и применённое «low». Подменённое не выдаётся за запрошенное. EffortMap читается только
    /// у провайдера с непустым SupportedEfforts (так устроен EffortFor: без списка — fail-open),
    /// поэтому список в конфиге есть, а карта приоритетнее него.
    /// </summary>
    [Fact]
    public async Task ЗамерыСтарта_EffortMap_ЗапрошенноеИПрименённоеРазличаются()
    {
        var providers = new LlmProviderRegistry(Helpers.TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:mapped:AnthropicBaseUrl"] = "http://127.0.0.1:18021",
            ["LlmProviders:mapped:IsLocal"] = "true",
            ["LlmProviders:mapped:SupportedEfforts:0"] = "low",
            ["LlmProviders:mapped:SupportedEfforts:1"] = "high",
            ["LlmProviders:mapped:EffortMap:high"] = "low",
            ["LlmProviders:mapped:Models:0:Id"] = "qwen-mapped",
        }));
        TurnStartTimings? timings = null;
        var args = await RunTurnAsync("qwen-mapped", effort: "high", providers: providers,
            inspectSession: s => timings = s.GetStartTimings());

        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--effort");
        idx.Should().BeGreaterOrEqualTo(0);
        arr[idx + 1].Should().Be("low", "EffortMap подменил high на low");
        timings!.EffortRequested.Should().Be("high", "запрошенное не переписано подменой");
        timings.EffortApplied.Should().Be("low", "в --effort ушло подменённое значение");
    }

    /// <summary>
    /// B2: пустой Session.Effort — это «не запрашивали»: requested=null, а applied=low у
    /// провайдера с SupportedEfforts. Паспорт показывает и дефолтную подстановку, не выдавая
    /// её за запрос человека.
    /// </summary>
    [Fact]
    public async Task ЗамерыСтарта_ПустойЗапрос_ЗапрошенноеNull()
    {
        TurnStartTimings? timings = null;
        await RunTurnAsync(LocalModelId, effort: null, providers: LocalProviders(),
            inspectSession: s => timings = s.GetStartTimings());

        timings!.EffortRequested.Should().BeNull("усилие не запрашивали — null, не пустая строка");
        timings.EffortApplied.Should().Be("low", "применённый уровень всё равно виден");
    }

    /// <summary>
    /// Сквозной ход на MiniMax-M3.1-Flash: при пустом Session.Effort уходит --effort medium
    /// из DefaultEffort каталога (без флага CLI шлёт high, на нём M3.1 тонет в рассуждениях),
    /// а явный выбор человека перебивает дефолт модели.
    /// </summary>
    [Theory]
    [InlineData(null, "medium")]
    [InlineData("high", "high")]
    [Trait("Category", "Slow")]
    public async Task ХодНаM31_DefaultEffortМодели(string? effort, string expected)
    {
        var providers = new LlmProviderRegistry(Helpers.TestConfig.Build(new Dictionary<string, string?>
        {
            ["LlmProviders:minimax:AnthropicBaseUrl"] = "https://api.minimax.io/anthropic",
            ["LlmProviders:minimax:ApiKey"] = "mm-key",
            ["LlmProviders:minimax:Models:0:Id"] = "MiniMax-M3.1-Flash[1m]",
            ["LlmProviders:minimax:Models:0:DefaultEffort"] = "medium",
        }));

        var args = await RunTurnAsync("MiniMax-M3.1-Flash[1m]", effort, providers);

        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--effort");
        idx.Should().BeGreaterOrEqualTo(0);
        arr[idx + 1].Should().Be(expected);
    }

    /// <summary>
    /// Усилие сабагента в JSON --agents подгоняется по модели ЭТОГО чата (EffortFor — единственная
    /// точка подмены, фича tier-effort): в контекст сабагента приходит сырое значение ячейки/персоны,
    /// а в файл уходит подогнанное. Без подмены сабагент на стороннем провайдере получил бы
    /// неподдерживаемый уровень («high» у провайдера с SupportedEfforts=["low"] — тот вернул бы 400).
    /// Мутация «писать сырое значение мимо EffortFor» обязана здесь краснеть.
    /// </summary>
    [Fact]
    public async Task AgentsJson_EffortSaabaGenta_PodgonyaetsyaPoModeliChata()
    {
        // Файл --agents снимается ДО убийства процесса: финализация убитого хода удаляет его
        // (ClaudeSession.cs:5862), поэтому чтение после хода не найдёт файл
        string? agentsJson = null;
        var args = await RunTurnAsync(LocalModelId, effort: null, providers: LocalProviders(),
            personaAgents: () => new PersonaAgentsContext([], [], ["denis"],
                [new PersonaAgentDef("denis", "Консультант", "промпт", ["Read"], null, null, 25, "high")]),
            inspectArgs: a =>
            {
                var arr = a.ToArray();
                var idx = Array.IndexOf(arr, "--agents");
                if (idx >= 0 && idx < arr.Length - 1) agentsJson = File.ReadAllText(arr[idx + 1]);
            });

        args!.Should().NotBeNull();
        agentsJson.Should().NotBeNull("ход обязан нести файл сабагентов");
        using var doc = System.Text.Json.JsonDocument.Parse(agentsJson!);
        var effort = doc.RootElement.GetProperty("denis").GetProperty("effort").GetString();
        effort.Should().Be("low", "high не поддерживается моделью чата — ближайший снизу low");
    }
}
