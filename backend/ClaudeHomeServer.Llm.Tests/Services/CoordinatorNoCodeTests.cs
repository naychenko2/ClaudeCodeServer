using System.Diagnostics;
using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Ф3 (гейт координатора фичи), сторона ClaudeSession: флаг контекста «координатор не
// пишет код» (CoordinatorNoCode) — (1) CoordinatorWriteGuard отказывает shell-запись
// и раньше до него дошёл только TeamImplement.CoordinatorNoCode, теперь флаг общий
// (ключевой чат фичи получает тот же гард, что штаб); (2) эффективный режим прав
// поднимается до Auto (PermissionModeGuard): в bypass/dontAsk CLI не спрашивает
// разрешений, гард был бы мёртв. Хранимый Session.Mode не переписывается — смена
// признака возвращает чат в режим, выбранный человеком.
[Collection(TestCollections.ProcessGlobalState)]
public class CoordinatorNoCodeTests : IDisposable
{
    private readonly List<Process> _processes = [];

    public void Dispose()
    {
        foreach (var p in _processes)
        {
            try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
            ProcessTestCleanup.SafeDispose(p);
        }
    }

    // --- П2: гард shell-записи по флагу контекста ---

    private static readonly MethodInfo Decide =
        typeof(ClaudeSession).GetMethod("DecidePermissionAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;

    private static ClaudeSession NewSession(Session info, bool coordinatorNoCode)
    {
        var context = new LlmSessionContext(
            RootPath: Path.GetTempPath(),
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null,
            CoordinatorNoCode: coordinatorNoCode);
        return new ClaudeSession(info, context);
    }

    private static Task<string> DecideAsync(ClaudeSession session, string toolName, string command)
    {
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(new { command }));
        return (Task<string>)Decide.Invoke(session, ["req-1", toolName, doc.RootElement.Clone(), new object()])!;
    }

    [Theory]
    [InlineData("cat > Program.cs << 'EOF'\nclass X {}\nEOF")]
    [InlineData("echo 'using System;' > Program.cs")]
    [InlineData("sed -i 's/old/new/' Program.cs")]
    public async Task КоординаторФичи_ShellЗапись_Deny(string command)
    {
        var info = new Session { PersonaId = "p1", Mode = ClaudeMode.AcceptEdits };
        await using var session = NewSession(info, coordinatorNoCode: true);

        (await DecideAsync(session, "Bash", command).WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().Be("deny", "запись содержимого файла через shell — П2 инварианта I3");
    }

    [Fact]
    public async Task КоординаторФичи_ПроверочнаяКоманда_AllowБезКарточки()
    {
        var info = new Session { PersonaId = "p1", Mode = ClaudeMode.AcceptEdits };
        await using var session = NewSession(info, coordinatorNoCode: true);

        // Эффективный режим поднят до Auto (Ф3): сборка/тесты — как безопасный Bash,
        // без карточки (ветка авто-разрешения EffectiveMode, а не хранимого режима).
        (await DecideAsync(session, "Bash", "dotnet build").WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().Be("allow");
    }

    [Fact]
    public async Task КоординаторФичи_BypassХранимый_ЭффективныйAuto_Разрешает()
    {
        // Бypass поднят до Auto: авто-разрешение shell по ЭФФЕКТИВНОМУ режиму. Без
        // EffectiveMode в :3505 стоял хранимый режим — ветка не сработала бы, запрос
        // ушёл на карточку (персона+AcceptEdits сюда не дотягивается: хранимый Bypass).
        var info = new Session { PersonaId = "p1", Mode = ClaudeMode.Bypass };
        await using var session = NewSession(info, coordinatorNoCode: true);

        (await DecideAsync(session, "Bash", "dotnet build").WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().Be("allow");
    }

    [Theory]
    [InlineData("cat > Program.cs << 'EOF'\nclass X {}\nEOF")]
    public async Task БезФлага_ShellЗапись_НеГардится(string command)
    {
        // Контроль: без флага гард не срабатывает — правило персона+AcceptEdits разрешает.
        var info = new Session { PersonaId = "p1", Mode = ClaudeMode.AcceptEdits };
        await using var session = NewSession(info, coordinatorNoCode: false);

        (await DecideAsync(session, "Bash", command).WaitAsync(TimeSpan.FromSeconds(10)))
            .Should().Be("allow");
    }

    // --- П3: эффективный режим в аргументах запуска ---

    // «CLI», который стартовал и молчит: захватывает args реального хода (по образцу
    // ClaudeSessionEffortArgsTests — реальный набор флагов, уходящих в процесс хода).
    private sealed class ArgsCapturingLauncher(List<Process> processes, TaskCompletionSource started) : IProcessLauncher
    {
        public IReadOnlyList<string>? CapturedArgs { get; private set; }
        public bool IsSandboxed => false;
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
                Track = false,
            };
            var process = LocalProcessRunner.Instance.Start(fake);
            lock (processes) processes.Add(process);
            started.TrySetResult();
            return process;
        }

        public int EstimateCommandLineLength(ProcessSpec spec) =>
            (spec.FileName ?? string.Empty).Length + spec.Args.Sum(TurnPromptAssembler.ArgCost);

        public void Kill(Process process, string? turnId = null)
        {
            try { process.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
        }
    }

    private async Task<(IReadOnlyList<string>? Args, Session Info)> RunTurnAsync(
        ClaudeMode mode, bool coordinatorNoCode, bool hands = false,
        IReadOnlyList<string>? extraDisallowed = null, bool withPersonaAgents = false)
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var root = Path.Combine(Path.GetTempPath(), "ccs-coord-no-code-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var launcher = new ArgsCapturingLauncher(_processes, started);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: _ => Task.CompletedTask,
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null, TasksMcp: null,
            Launcher: launcher, ContentRootPath: root, OwnerId: "owner-1",
            HandsEnabled: hands,
            CoordinatorNoCode: coordinatorNoCode,
            ExtraDisallowedTools: extraDisallowed,
            // Ф4 (П4): персон-агенты — провайдер с одним определением; зовётся BuildArgs
            // только если Task не в --disallowedTools (ClaudeSession.cs:4293)
            PersonaAgentsProvider: withPersonaAgents ? () => new PersonaAgentsContext(
                [], [], ["kira"],
                [new PersonaAgentDef("kira", "Фронтенд", "промпт-kira", [], null, null, 10, null)]) : null);
        var providers = new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection().Build());
        // Модель пустая — родной Claude: провайдер и пул ключей не нужны, ход доходит до сборки args.
        var info = new Session { Model = "", Mode = mode };
        var session = new ClaudeSession(info, context, providers: providers);

        try
        {
            await session.SendMessageAsync("тестовый ход");
            var done = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(15)));
            done.Should().Be(started.Task, "процесс хода обязан стартовать");
            launcher.CapturedArgs.Should().NotBeNull("args хода собираются до запуска процесса");
            Process cli;
            lock (_processes) cli = _processes[^1];
            cli.Kill();
            return (launcher.CapturedArgs, info);
        }
        finally
        {
            try { Directory.Delete(root, recursive: true); } catch { /* уже удалён */ }
        }
    }

    private static string ModeFlag(IReadOnlyList<string>? args)
    {
        var arr = args!.ToArray();
        var idx = Array.IndexOf(arr, "--permission-mode");
        idx.Should().BeGreaterOrEqualTo(0, "флаг режима прав ставится всегда");
        return arr[idx + 1];
    }

    [Theory]
    // ToCliFlag деградирует Auto в "acceptEdits" (headless-CLI не исполняет настоящий auto):
    // для хранимого AcceptEdits строка флага не меняется — смысл подъёма в серверных
    // проверках EffectiveMode (выше) и в снятии bypass/dontAsk, где флаг реально другой.
    [InlineData(ClaudeMode.Bypass, "acceptEdits")]
    [InlineData(ClaudeMode.DontAsk, "acceptEdits")]
    [InlineData(ClaudeMode.Default, "default")]
    [InlineData(ClaudeMode.Plan, "plan")]
    public async Task ФлагКоординатора_ЭффективныйРежимВАргументах(ClaudeMode mode, string expected)
    {
        var (args, _) = await RunTurnAsync(mode, coordinatorNoCode: true);

        ModeFlag(args).Should().Be(expected);
    }

    [Theory]
    [InlineData(ClaudeMode.Bypass, "bypassPermissions")]
    [InlineData(ClaudeMode.DontAsk, "dontAsk")]
    public async Task БезФлага_РежимКакВыбралЧеловек(ClaudeMode mode, string expected)
    {
        var (args, _) = await RunTurnAsync(mode, coordinatorNoCode: false);

        ModeFlag(args).Should().Be(expected, "хранимый Session.Mode не переписывается");
    }

    [Fact]
    public async Task ФлагКоординатора_AcceptEdits_АргументКакAuto_ХранимыйРежимЦел()
    {
        // С флагом и Mode=AcceptEdits аргумент запуска равен ClaudeMode.Auto.ToCliFlag()
        // (ToCliFlag деградирует Auto в acceptEdits — строка совпадает со флагом AcceptEdits,
        // но серверные проверки авто-режима идут по эффективному режиму), а Session.Mode
        // НЕ переписан: смена признака возвращает чат в режим, выбранный человеком.
        var (args, info) = await RunTurnAsync(ClaudeMode.AcceptEdits, coordinatorNoCode: true);

        ModeFlag(args).Should().Be(ClaudeMode.Auto.ToCliFlag());
        info.Mode.Should().Be(ClaudeMode.AcceptEdits, "хранимый режим не переписывается");
    }

    [Fact]
    public async Task БезФлага_AcceptEdits_АргументКакAcceptEdits()
    {
        var (args, info) = await RunTurnAsync(ClaudeMode.AcceptEdits, coordinatorNoCode: false);

        ModeFlag(args).Should().Be(ClaudeMode.AcceptEdits.ToCliFlag());
        info.Mode.Should().Be(ClaudeMode.AcceptEdits);
    }

    [Fact]
    public async Task ФлагКоординатора_ХодСРуками_РежимТожеПоднят()
    {
        // Ветка рук: HandsPermissionMode понижает только Bypass, dontAsk прошёл бы как есть —
        // с флагом он поднят до Auto (CLI-строка acceptEdits), гард остаётся живым.
        var (args, _) = await RunTurnAsync(ClaudeMode.DontAsk, coordinatorNoCode: true, hands: true);

        ModeFlag(args).Should().Be("acceptEdits");
    }

    // Ф4 (П4): у ключевого чата фичи персон-агентов в аргументах хода нет — запрет Task
    // в --disallowedTools выключает сборку персон-агентов (ClaudeSession.BuildArgs: провайдер
    // зовётся только без Task в запретах), и --agents не дописывается вовсе. Запрет Task
    // приходит из FeatureCoordinatorExtraDisallowed (TeamImplementPrompts).
    [Fact]
    public async Task ФлагКоординатора_ПерсонАгентовВАргументахНет()
    {
        var (args, _) = await RunTurnAsync(ClaudeMode.Default, coordinatorNoCode: true,
            extraDisallowed: ["Task"], withPersonaAgents: true);

        args.Should().NotContain("--agents", "запрет Task выключает персон-агентов (П4 инварианта I3)");

        // Контроль: без запрета Task те же персон-агенты доезжают в --agents
        var (control, _) = await RunTurnAsync(ClaudeMode.Default, coordinatorNoCode: false,
            withPersonaAgents: true);
        control.Should().Contain("--agents", "без запрета персон-агенты передаются как обычно");
    }
}