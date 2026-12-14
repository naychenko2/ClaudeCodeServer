using System.Diagnostics;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Явный отказ вместо тихой подмены креденшалов (обязательный пункт 2 ревью b5ef6e28):
// когда запись пула не может обслужить ход ни одним маршрутом (ResolveAuth == null —
// оба маршрута мертвы), запуск CLI с учёткой ХОСТА (~/.claude/.credentials.json) недопустим:
// ход уходил бы чужой квотой молча. Раньше подписочный блок просто пропускался, а комментарий
// обещал «штатный отказ оркестрации фолбэка» — фактически подмены не было видно. Теперь
// RunTurnAsync бросает SubscriptionRouteRefusedException, ход завершается честным
// ErrorMessage, процесс не стартует.
//
// Платформонезависимость (CI — ubuntu): «CLI» — cmd/sh-сон, как в
// ClaudeSessionSubscriptionThirdPartyEnvTests. Мутация (возврат к пропуску блока при
// null-auth) краснит этот тест: стартует процесс и отказ в ленту не приходит.
public class ClaudeSessionSubscriptionDeadRouteRefusalTests : IDisposable
{
    private const string SubKey = "claude-2";

    private readonly string _tempDir = Path.Combine(Path.GetTempPath(),
        "ccs_sub_deadroute_" + Guid.NewGuid().ToString("N"));
    private readonly List<Process> _processes = [];

    public ClaudeSessionSubscriptionDeadRouteRefusalTests() => Directory.CreateDirectory(_tempDir);

    public void Dispose()
    {
        foreach (var p in _processes)
        {
            try { if (!p.HasExited) p.Kill(entireProcessTree: true); } catch { /* уже мёртв */ }
            ProcessTestCleanup.SafeDispose(p);
        }
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    // Запись пула с двумя маршрутами: OAuth-токен + резервный API-ключ. Сторонних провайдеров
    // в конфиге нет — модель «sonnet» резолвится в родной Claude (пул-блок выполняется).
    private (LlmProviderRegistry Providers, ClaudeSubscriptionPool Pool) BuildConfig()
    {
        var dict = new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            [$"{ClaudeSubscriptionPool.Section}:{SubKey}:OAuthToken"] = "oauth-sub-token",
            [$"{ClaudeSubscriptionPool.Section}:{SubKey}:FallbackApiKey"] = "sk-ant-fallback-sub",
        };
        var config = TestConfig.Build(dict);
        return (new LlmProviderRegistry(config), new ClaudeSubscriptionPool(config));
    }

    // «CLI», который стартовал и молчит: захватывает env хода и следит за фактом запуска —
    // в этом тесте процесс стартовать НЕ должен (отказ на сборке env, до Process.Start).
    private sealed class EnvCapturingLauncher(List<Process> processes, TaskCompletionSource started)
        : IProcessLauncher
    {
        public Dictionary<string, string>? CapturedEnv { get; private set; }
        public bool IsSandboxed => false;
        public bool TargetIsWindows => OperatingSystem.IsWindows();
        public IPathMapper Paths => IdentityPathMapper.Instance;
        public string ClaudeCliCommand => "fake-claude";
        public string HostTempDir => Path.GetTempPath();
        public string? McpApiUrlOverride => null;

        public Process Start(ProcessSpec spec)
        {
            CapturedEnv = spec.Env is null ? null : new Dictionary<string, string>(spec.Env);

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

        public int EstimateCommandLineLength(ProcessSpec spec)
        {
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

    [Fact]
    public async Task ХодСМёртвымМаршрутомПодписки_ОтказываетсяИНеСтартовалКлиент()
    {
        var (providers, pool) = BuildConfig();
        // Оба маршрута записи мертвы: OAuth-окно исчерпано, резервный API-ключ — на лимите.
        pool.MarkExhausted(SubKey, DateTime.UtcNow.AddHours(2));
        pool.MarkApiExhausted(SubKey, DateTime.UtcNow.AddHours(1));
        pool.ResolveAuth(SubKey).Should().BeNull("предусловие: запись не обслужит ход");

        var messages = new List<ServerMessage>();
        var messagesLock = new object();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var root = Path.Combine(_tempDir, "root");
        Directory.CreateDirectory(root);
        var launcher = new EnvCapturingLauncher(_processes, started);
        var context = new LlmSessionContext(
            RootPath: root,
            OnMessage: m =>
            {
                lock (messagesLock) messages.Add(m);
                return Task.CompletedTask;
            },
            RawSystemPrompt: null, BuiltInSystemPrompt: ClaudeHomeServer.Services.ProjectManager.BuiltInSystemPrompt,
            PermissionRules: null,
            TasksMcp: null,
            Launcher: launcher);
        var session = new ClaudeSession(new Session { Model = "sonnet", Provider = SubKey }, context,
            providers: providers, subscriptionPool: pool);

        await session.SendMessageAsync("тестовый ход");

        // Отказ приходит быстро (сборка env до процесса). Ждём ErrorMessage; процесс при этом
        // НЕ стартует — это и есть суть проверки: клиент не уходит на учётку хоста.
        ErrorMessage? refusal = null;
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (DateTime.UtcNow < deadline && refusal is null)
        {
            lock (messagesLock) refusal = messages.OfType<ErrorMessage>().FirstOrDefault();
            if (refusal is null) await Task.Delay(20);
        }

        refusal.Should().NotBeNull(
            "мёртвый маршрут — явный отказ хода, а не запуск CLI без подписочного env");
        refusal!.Text.Should().Contain("не может его обслужить",
            "человеческая формулировка TurnFailureText.SubscriptionRouteDead");
        refusal.Text.Should().Contain(SubKey, "ключ записи в тексте отказа");
        refusal.Details.Should().NotBeNullOrWhiteSpace("сырая причина — под «Подробностями»");
        // Маркер классу RouteDead (находка 3 ревью 59eb0e06): без него адаптер увидит
        // неизвестный класс и не отправит ход на живую соседнюю подписку. Мутация «ветка
        // SubscriptionRouteRefusedException в catch QueueTurnAsync убрана» краснит это
        // утверждение: Details придёт без префикса.
        refusal.Details.Should().StartWith(TurnErrorClassifier.SubscriptionRouteDeadMarker,
            "маркер мёртвого маршрута — первым токеном Details для классификатора адаптера");

        // Клиент не стартовал: ни процесса, ни captured env. Даём 5 секунд — если мутация
        // вернула пропуск блока, процесс успел бы стартовать здесь.
        var processStarted = await Task.WhenAny(started.Task, Task.Delay(TimeSpan.FromSeconds(5)));
        processStarted.Should().NotBe(started.Task,
            "при ResolveAuth == null процесс CLI не запускается вовсе");
        launcher.CapturedEnv.Should().BeNull("env хода не собиралось — процесса не было");
    }
}