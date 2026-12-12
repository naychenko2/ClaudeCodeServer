using System.Diagnostics;
using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Turn;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// W3-JOURNAL: единственный журнал добавок фолбэка (Accepted/Durable/Carried/Restored/Lost)
// и единственный вызов RestoreSteer. Доказательство доставки — uuid в ТОЧНОМ resume текущего
// профиля (тот же шов, что у вердикта W2: FindMainTranscriptExact + ContainsUserUuid), не эхо,
// не result, не события хода. На ротации суффикс от первой недоказанной добавки XOR restore;
// в финале каждый недоказанный восстановлен ровно один раз. Primary при живых steer держит
// AttemptTcs, терминал, drain, Settle и паспорт; наружу — один агрегированный primary+tail
// Result и один паспорт. Обычный ход (без добавок) не задерживается.
//
// Обёрнутый прогон — фейковый адаптер с контрактом стира: тексты подаваемых попыток и записи
// «stdin» видны тесту (суффикс наблюдаем прямо). Вердикты, которые вынес бы настоящий
// ClaudeSession (по хвосту/окну/смерти), тест подаёт подписчику журнала напрямую: время и
// порядок вердиктов здесь детерминированы, их генерация покрыта ClaudeSessionSteerTests (W2).
public class FallbackSteerJournalTests
{
    private static readonly string CsId = "csid-journal-test";

    private readonly List<ServerMessage> _downstream = [];
    private readonly List<(string Text, string Id)> _restoreCalls = [];
    private readonly List<string> _restoreFails = [];
    private readonly List<TurnCompleted> _events = [];

    private bool _restoreEnabled = true; // false — шва нет (тесты без SessionManager)

    // Фейковый внутренний адаптер: скрипты событий на каждую попытку + журнал-зеркало стира.
    // TrySteerAsync — калька контракта ClaudeSession: живой ход → Accepted с записью строки;
    // нет хода → TurnEnded. Идемпотентности по id здесь НЕТ сознательно: журнал обязан держать
    // её сам, даже когда inner принимает тот же id повторно.
    private sealed class FakeSteerInner(Session info) : ILlmSessionAdapter
    {
        public Session Info { get; } = info;
        public Func<ServerMessage, Task>? Sink;
        public Queue<Action> Scripts { get; } = new();
        public List<(string Provider, string? Model)> Attempts { get; } = [];
        // Текст каждой поданой попытки — по нему наблюдаем суффикс («база\n\nдобавка»).
        public List<string> TurnTexts { get; } = [];
        // Конкурентная коллекция: TrySteerAsync зовётся из десяти Task.Run одновременно
        // (Journal_TenConcurrentAccepted) — Add в обычный List терял элементы (гонка мока,
        // не SUT: на слитом дереве падало как 9 из 10).
        public System.Collections.Concurrent.ConcurrentBag<(string Text, string Id)> Steers { get; } = new();
        public bool LiveTurn = true;

        public LlmCapabilities Capabilities => LlmCapabilitiesCatalog.Claude;
        public int CurrentTurnAgentDepth => 0;
        public bool CurrentTurnSuppressTasksExecute => false;
        public bool HasLiveTurn => false;
        public bool HasQueuedTurn => false;
        public bool OrchestrationActive => false;
        public bool HasPendingBg => false;
        public bool HasTrackedBg => false;
        public bool HasTrackedCommandBg => false;
        public bool IsContinuationInFlight => false;
        public long SubmittedTurnSeq { get; private set; }

        public Task SendMessageAsync(string text, IReadOnlyList<string>? attachedPaths = null,
            int agentDepth = 0, bool suppressTasksExecute = false, string? turnModelOverride = null)
        {
            SubmittedTurnSeq++;
            Attempts.Add((Info.Provider ?? "", Info.Model));
            TurnTexts.Add(text);
            if (Scripts.Count > 0) Scripts.Dequeue()();
            return Task.CompletedTask;
        }

        public void Emit(ServerMessage msg) => Sink?.Invoke(msg).GetAwaiter().GetResult();

        public Task<SteerOutcome> TrySteerAsync(string text, string steerId)
        {
            if (!LiveTurn) return Task.FromResult(SteerOutcome.TurnEnded);
            Steers.Add((text, steerId));
            return Task.FromResult(SteerOutcome.Accepted);
        }

        public bool HasSteerEcho(string steerId) => false;

        public Task StartAsync() => Task.CompletedTask;
        public Task CompactAsync() => Task.CompletedTask;
        public void RespondPermission(string requestId, string behavior) { }
        public void AnswerQuestion(string toolUseId, string updatedInputJson) { }
        public void RespondPlan(string requestId, bool approve, string? feedback) { }
        public bool TrySetPermissionModeLive(ClaudeMode mode) => false;
        public bool TrySetModelLive(string model) => false;
        public void Interrupt() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private sealed class Harness
    {
        public FallbackLlmSessionAdapter Sut = null!;
        public FakeSteerInner Inner = null!;
        public string ProfileRoot = "";
        public string Cwd = "";
    }

    private static ClaudeSubscriptionPool BuildPool(params string[] keys)
    {
        var dict = new Dictionary<string, string?>();
        foreach (var key in keys)
            dict[$"ClaudeSubscriptions:{key}:OAuthToken"] = $"token-{key}";
        return new ClaudeSubscriptionPool(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Реестр провайдеров нужен каркасу как в боевом конфиге: ResolveRootFor по ключу пула
    // даёт профиль подписки (sub-*), и TryMigrateTranscript не отклоняет кандидата из-за
    // несуществующего dstRoot. «sonnet» в реестре нет — остаётся нативной моделью пула.
    private static LlmProviderRegistry BuildProviders()
    {
        var dict = new Dictionary<string, string?>
        {
            ["LlmProviders:deepseek:ApiKey"] = "sk-test",
            ["LlmProviders:deepseek:AnthropicBaseUrl"] = "https://api.example.com",
            ["LlmProviders:deepseek:Models:0:Id"] = "deepseek-chat",
            // local-qwen — ЛОКАЛЬНЫЙ провайдер шага цепочки (IsLocal) для pre-flight пробы
            // StepLocalDownAsync (окно стир-ротации, круг 3 Blocker 1)
            ["LlmProviders:local-qwen:AnthropicBaseUrl"] = "http://127.0.0.1:8080",
            ["LlmProviders:local-qwen:IsLocal"] = "true",
            ["LlmProviders:local-qwen:Models:0:Id"] = "qwen38-27b",
        };
        return new LlmProviderRegistry(new ConfigurationBuilder().AddInMemoryCollection(dict).Build());
    }

    // Проба с управляемым окном: CheckAsync по gated-ключу ставит флаг входа и висит до
    // результата из TCS — реальное await-окно для «Стопа». Не-gated ключи отдают
    // NotApplicable, чтобы StepLocalDownAsync не завис на gate (не-локальные шаги живы).
    // Образец — GatedLocalProbe в FallbackProjectPolicyTests.
    private sealed class GatedLocalProbe(string gatedKey,
        TaskCompletionSource<LocalProbeOutcome> gate) : ILocalEndpointProbe
    {
        public volatile bool Entered;
        public Task<LocalProbeOutcome> CheckAsync(LlmProviderConfig provider, CancellationToken ct = default)
        {
            if (provider.Key != gatedKey) return Task.FromResult(LocalProbeOutcome.NotApplicable);
            Entered = true;
            return gate.Task;
        }
        public bool TryGetKnownContextWindow(string providerKey, out int window) { window = 0; return false; }
        public void Invalidate(string providerKey) { }
    }

    private static string NewTempDir()
    {
        var dir = Path.Combine(Path.GetTempPath(), "ccs_jrn_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static string Flatten(string cwd) =>
        string.Concat(cwd.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));

    private Harness BuildSut(ClaudeSubscriptionPool pool, bool transcriptOnServer = true,
        IReadOnlyList<string>? chain = null, ILocalEndpointProbe? localProbe = null,
        TaskCompletionSource<bool>? restoreGate = null)
    {
        var h = new Harness();
        // Профиль прогона и cwd — временные: точный путь транскрипта резолвится по ним
        // (_profileRoot + ResolveCwd), тест ничего не пишет в живой ~/.claude.
        h.ProfileRoot = NewTempDir();
        h.Cwd = Path.Combine(h.ProfileRoot, "cwd-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(h.Cwd);

        var session = new Session { Model = "sonnet", Provider = "acc-a", ClaudeSessionId = CsId };
        h.Inner = new FakeSteerInner(session);
        var bus = new TurnEventBus();
        bus.OnNotification<TurnCompleted>(e => { lock (_events) _events.Add(e); return Task.CompletedTask; });

        var downstream = _downstream;
        var restoreCalls = _restoreCalls;
        var restoreFails = _restoreFails;
        h.Sut = new FallbackLlmSessionAdapter(h.Inner,
            () => session.Model,
            msg => { lock (downstream) downstream.Add(msg); return Task.CompletedTask; },
            pool, BuildProviders(), h.Cwd, launcher: null, initialProfileRoot: h.ProfileRoot,
            isChildTurn: () => false,
            effectiveChain: chain is null ? null : () => chain,
            localProbe: localProbe,
            transcriptOnServer: transcriptOnServer,
            events: bus,
            egressRetryDelay: TimeSpan.FromMilliseconds(10),
            restoreSteer: _restoreEnabled
                ? (text, id) =>
                {
                    lock (restoreCalls) restoreCalls.Add((text, id));
                    // Гейт restore-шва (await-окно restore стир-финализации, B3 круг 4):
                    // вызов записан и висит до результата из TCS — реальный момент для «Стопа».
                    // Образец — GatedLocalProbe (окно стир-ротации, круг 3 Blocker 1).
                    if (restoreGate is not null) return restoreGate.Task;
                    var failed = false;
                    lock (restoreFails) failed = restoreFails.Contains(id);
                    return Task.FromResult(!failed);
                }
                : null);
        h.Inner.Sink = h.Sut.HandleMessageAsync;
        return h;
    }

    // ── Каркас сценариев ────────────────────────────────────────────────────────────────

    private static string NewId() => Guid.NewGuid().ToString("N");

    private static ResultMessage Primary() => new("success", 120, 1,
        new UsageInfo(100, 50, 0, 0), 1.0, DurationApiMs: 10);
    private static ResultMessage ApiErr(string status) =>
        new("success", 120, 1, new UsageInfo(100, 50, 0, 0), 1.0, ApiErrorStatus: status, DurationApiMs: 10);

    // Состав хвоста — как у боевого эпизода W2: дельта своего эпизода (usage +50/+50, +1.0, +30мс).
    private static SteerTailResult Tail() => new("success", 80, 0,
        new UsageInfo(50, 50, 0, 0), 1.0, null, null, 30, null, null, null);

    // Доказательство доставки — user-запись с этим uuid в ТОЧНОМ пути текущего профиля.
    private static void WriteProof(Harness h, string uuid)
    {
        var path = Path.Combine(h.ProfileRoot, "projects", Flatten(h.Cwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path,
            "{\"type\":\"user\",\"uuid\":\"" + uuid + "\",\"message\":{\"role\":\"user\",\"content\":\"ход\"}}\n");
    }

    private List<ServerMessage> Downstream() { lock (_downstream) return [.. _downstream]; }
    private List<(string Text, string Id)> Restores() { lock (_restoreCalls) return [.. _restoreCalls]; }
    private List<TurnCompleted> Events() { lock (_events) return [.. _events]; }

    private static async Task WaitForAsync(Func<bool> condition, string what, int timeoutMs = 10000)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (condition()) return;
            await Task.Delay(20);
        }
        throw new TimeoutException($"Не дождался: {what}");
    }

    // Короткое окно тишины: «терминала нет» как наблюдаемый факт (держание primary).
    private static async Task QuietAsync() => await Task.Delay(200);

    private static SteerDeliveryVerdict VerdictCompleted(string id) => new([id], [], Tail());
    private static SteerDeliveryVerdict VerdictUnproven(string id) => new([], [id], Tail());
    private static SteerDeliveryVerdict VerdictUnprovenNoTail(params string[] ids) => new([], [.. ids], null);

    // Доказательство queued-формы (P2): attachment queued_command с source_uuid — CLI записал
    // поставленную в очередь строку. Тот же точный путь; profileRoot — когда писать не в
    // исходный профиль, а в текущий (после переноса пары).
    private static void WriteQueuedProof(Harness h, string uuid, string? profileRoot = null)
    {
        var root = profileRoot ?? h.ProfileRoot;
        var path = Path.Combine(root, "projects", Flatten(h.Cwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.AppendAllText(path,
            "{\"type\":\"attachment\",\"attachment\":{\"type\":\"queued_command\",\"source_uuid\":\"" + uuid + "\",\"content\":\"добавка\"}}\n");
    }

    // Текущий профиль этой пары (после переноса) — приватное поле адаптера: тест читает
    // фактическое состояние, а не дублирует раскладку ResolveRootFor.
    private static string CurrentProfileRoot(Harness h) =>
        (string)typeof(FallbackLlmSessionAdapter)
            .GetField("_profileRoot", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(h.Sut)!;

    // Состояние записи журнала (приватный тип — тест читает его, не дублирует).
    private static string StateOf(object turn, string steerId)
    {
        var steers = (System.Collections.IList)turn.GetType().GetField("Steers")!.GetValue(turn)!;
        foreach (var r in steers)
            if ((string)r.GetType().GetProperty("SteerId")!.GetValue(r)! == steerId)
                return r.GetType().GetProperty("State")!.GetValue(r)!.ToString()!;
        throw new InvalidOperationException($"Запись {steerId} в журнале не найдена");
    }

    // Ход запущен, первая попытка подана (без скрипта: события подаёт сам тест).
    private async Task StartedAsync(Harness h)
    {
        await h.Sut.SendMessageAsync("база");
        await WaitForAsync(() => h.Inner.Attempts.Count >= 1, "подача первой попытки");
    }

    private ResultMessage SingleResult() => Downstream().OfType<ResultMessage>().Single();

    // ── 1. Result-ротация: точный uuid без суффикса, недоказанный переносится ───────────

    [Fact]
    public async Task Journal_ResultRotation_ExactUuidSkipsSuffix_MissingUuidCarries()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var idProven = NewId();
        var idMissing = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("доказанная добавка", idProven)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("недоказанная добавка", idMissing)).Should().Be(SteerOutcome.Accepted);

        // Primary с ошибкой доставки + вердикт: один id доказан, второй нет.
        WriteProof(h, idProven);
        h.Inner.Emit(ApiErr("500"));
        await QuietAsync();
        Downstream().OfType<ResultMessage>().Should().BeEmpty("primary под живым журналом держится");

        // Вторая попытка: её primary тест отдаст сам (скрипт на момент подачи).
        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([idProven], [idMissing], Tail()));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        // Суффикс — от первой недоказанной и только из недоказанных: доказанный не переносится.
        h.Inner.TurnTexts[1].Should().Be("база\n\nнедоказанная добавка");
        h.Inner.Steers.Should().HaveCount(2, "записи inner — только исходные принятия, вторичных нет");
        Restores().Should().BeEmpty("суффикс XOR restore: на ротации RestoreSteer не зовётся");
        h.Inner.Attempts[1].Provider.Should().Be("acc-b", "тихая ротация пула: та же модель, другая подписка");

        // Вторая попытка успешна и доказана — наружу один результат, restore нет.
        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictCompleted(idMissing));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        SingleResult().Subtype.Should().Be("success");
        Restores().Should().BeEmpty();
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.SteersAccepted.Should().Be(2);
        p.SteersReplayed.Should().Be(1, "idMissing когда-либо переносилась суффиксом");
        p.SteersRestored.Should().Be(0);
        p.SteersLost.Should().Be(0);
    }

    // ── 2. Primary до вердикта держит терминал, drain и паспорт; потом — один результат ─

    [Fact]
    public async Task Journal_PrimaryResultBeforeConfirmation_HoldsTerminalAndPassport()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка до вердикта", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        // До вердикта: ни Result'а, ни Exited'а, ни drain, ни паспорта — ничего терминального.
        await QuietAsync();
        Downstream().OfType<ResultMessage>().Should().BeEmpty("primary задержан: SessionManager не видел конца хода");
        Downstream().OfType<ExitedMessage>().Should().BeEmpty();
        Events().Should().BeEmpty("паспорт — в finally оркестрации, она ещё идёт");
        h.Sut.OrchestrationActive.Should().BeTrue();
        Restores().Should().BeEmpty();

        // Вердикт: доставлен + хвост. Финализация: ровно один агрегированный result и паспорт.
        await h.Sut.OnSteerVerdictAsync(VerdictCompleted(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "агрегированный result");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        var res = SingleResult();
        res.Subtype.Should().Be("success");
        // Null-safe сумма primary+tail: usage (100+50, 50+50), cost 1.0+1.0, duration 120+80,
        // numTurns 1+0, apiMs 10+30.
        res.Usage!.InputTokens.Should().Be(150);
        res.Usage.OutputTokens.Should().Be(100);
        res.TotalCostUsd.Should().Be(2.0);
        res.DurationMs.Should().Be(200);
        res.NumTurns.Should().Be(1);
        res.DurationApiMs.Should().Be(40);

        // Паспорт ровно один; хвост не умножается на id.
        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("success");
        p.SteersAccepted.Should().Be(1);
        p.SteersReplayed.Should().Be(0);
        p.SteersRestored.Should().Be(0);
        p.SteersLost.Should().Be(0);
        Downstream().OfType<ExitedMessage>().Should().BeEmpty();
    }

    // ── 3. Ротация при недоказанном: суффикс один, restore ноль ─────────────────────────

    [Fact]
    public async Task Journal_RotationUnproven_UsesSuffixXorRestore()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("уточнение без доказательства", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        // AttemptTcs ждёт вердикта: второй попытки и терминала нет.
        await QuietAsync();
        h.Inner.Attempts.Should().HaveCount(1, "AttemptTcs ждёт: подготовка Carried — после вердикта");
        Downstream().OfType<ResultMessage>().Should().BeEmpty();
        Events().Should().BeEmpty();

        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        h.Inner.TurnTexts[1].Should().Be("база\n\nуточнение без доказательства", "суффикс один");
        Restores().Should().BeEmpty("суффикс XOR restore: RestoreSteer на ротации не зовётся");
        h.Inner.Attempts[1].Provider.Should().Be("acc-b");

        // Финал после второй попытки: Carried осталась недоказанной → restore ровно один.
        // Вердик второго эпизода — после того, как второй primary прошёл HandleMessageAsync
        // (держится): раньше — был бы поздним для ещё не держанной попытки.
        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        Restores().Should().ContainSingle().Which.Id.Should().Be(id);
        SingleResult().Subtype.Should().Be("success", "restore принят — потеря нет");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events()[0].Passport!.SteersReplayed.Should().Be(1);
        Events()[0].Passport!.SteersRestored.Should().Be(1);
    }

    // ── 4. Вторая попытка умерла до впитывания — Carried restore'ится на исчерпании ─────

    [Fact]
    public async Task Journal_SecondAttemptDiesBeforeConsumption_RestoresCarriedOnExhaustion()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("уточнение, которое не впитали", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        // Смерть второй попытки до consumption: Exited без result (смерть без primary —
        // прежняя ветка ProcessGone, за ней финальный restore).
        h.Inner.Scripts.Enqueue(() => h.Inner.Emit(new ExitedMessage(h.Inner.SubmittedTurnSeq)));
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");
        h.Inner.TurnTexts[1].Should().Be("база\n\nуточнение, которое не впитали");

        // Вторая попытка умерла; ротировать нечем (обе подписки tried) → исчерпание.
        // Carried при пустой смерти попытки остаётся недоказанной → restore ровно один.
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал исчерпания");
        Restores().Should().ContainSingle().Which.Id.Should().Be(id);
        Restores().Should().ContainSingle("ровно один restore на id");
        SingleResult().Subtype.Should().Be("error", "исчерпание фолбэка — честный error");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle("паспорт один, даже через стир-исчерпание");
        Events()[0].Passport!.SteersReplayed.Should().Be(1);
        Events()[0].Passport!.SteersRestored.Should().Be(1);
    }

    // ── 5. Доказанное до смерти не реплеится ────────────────────────────────────────────

    [Fact]
    public async Task Journal_ConfirmedBeforeDeath_IsNotReplayed()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("доказанная до конца", id)).Should().Be(SteerOutcome.Accepted);
        WriteProof(h, id); // uuid уже в точном транскрипте

        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(VerdictCompleted(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "агрегированный result");

        Restores().Should().BeEmpty("доказанное не восстанавливается");
        var res = SingleResult();
        res.Subtype.Should().Be("success");
        res.Usage!.InputTokens.Should().Be(150, "агрегация primary+tail");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        Events()[0].Passport!.SteersReplayed.Should().Be(0);
        Events()[0].Passport!.SteersRestored.Should().Be(0);
    }

    // ── 6. Эхо — не доказательство: чужой/отсутствующий resume → Unproven ───────────────

    [Fact]
    public async Task Journal_WrongOrMissingResume_DoesNotUseEchoAsProof()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка без uuid в транскрипте", id)).Should().Be(SteerOutcome.Accepted);
        WriteProof(h, NewId()); // транскрипт есть, но с ЧУЖИМ uuid

        h.Inner.Emit(Primary());
        await QuietAsync();
        // Вердикт Unproven (так его вынес бы настоящий ClaudeSession: чужой uuid).
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Сигнал эха (HasSteerEcho) ничего не доказывал бы и в проде: журнал id не сделал
        // Durable — путь один, restore (ровно один), а не «доказано».
        Restores().Should().ContainSingle().Which.Id.Should().Be(id);
        h.Sut.HasSteerEcho(id).Should().BeFalse("фейковый inner не эхает; эхо не меняло бы исход");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events()[0].Passport!.SteersRestored.Should().Be(1);
        Events()[0].Passport!.SteersLost.Should().Be(0);
    }

    // ── 7. Исчерпание: каждого недоказанного — ровно один restore ───────────────────────

    [Fact]
    public async Task Journal_Exhaustion_RestoresEveryUnprovenOnce()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id1 = NewId();
        var id2 = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("первая", id1)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("вторая", id2)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id1, id2));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        Restores().Should().HaveCount(2, "по одному restore на id, в исходном порядке");
        Restores().Select(r => r.Id).Should().Equal(id1, id2);
        Downstream().OfType<ResultMessage>().Should().ContainSingle();

        // Повторный вердикт тех же id — no-op: ни второго restore, ни второго терминала.
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id1, id2));
        await QuietAsync();
        Restores().Should().HaveCount(2, "повторный вердикт не увеличивает историю/live");
        Downstream().OfType<ResultMessage>().Should().ContainSingle();
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events()[0].Passport!.SteersAccepted.Should().Be(2);
        Events()[0].Passport!.SteersRestored.Should().Be(2);
    }

    // ── 8. Старый транскрипт в чужом cwd — не доказательство ────────────────────────────

    [Fact]
    public async Task Journal_StaleTranscriptInOtherCwd_IsNotProof()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка при чужом cwd", id)).Should().Be(SteerOutcome.Accepted);

        // Копия той же сессии в чужом cwd (тот же csid, тот же uuid) — её нашёл бы обход
        // AllowedRoots/FindTranscript. В ТОЧНОМ пути текущего профиля файла нет — доказатель-
        // ния нет, и это наблюдаемо: id переносится суффиксом (был бы найден чужой копией —
        // стал бы Durable без суффикса).
        var otherCwd = NewTempDir();
        var foreign = Path.Combine(h.ProfileRoot, "projects", Flatten(otherCwd), CsId + ".jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(foreign)!);
        File.AppendAllText(foreign,
            "{\"type\":\"user\",\"uuid\":\"" + id + "\",\"message\":{\"role\":\"user\",\"content\":\"ход\"}}\n");

        h.Inner.Emit(Primary());
        await QuietAsync();
        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");
        h.Inner.TurnTexts[1].Should().Be("база\n\nдобавка при чужом cwd",
            "чужой cwd не доказательство: id остался недоказанным и перенесён суффиксом");

        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        Restores().Should().ContainSingle().Which.Id.Should().Be(id);
    }

    // ── 9. Две добавки: суффикс начинается с первой недоказанной ────────────────────────

    [Fact]
    public async Task Journal_TwoSteers_SuffixStartsAtFirstUnproven()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id1 = NewId();
        var id2 = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("первая добавка", id1)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("вторая добавка", id2)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        // id1 доказан (Durable), id2 — нет: суффикс следующей попытки — от первой
        // недоказанной (id2) и не включает доказанную.
        WriteProof(h, id1);
        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([id1], [id2], Tail()));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        h.Inner.TurnTexts[1].Should().Be("база\n\nвторая добавка",
            "суффикс от первой недоказанной в исходном порядке; доказанное не переносится");

        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id2));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        Restores().Should().ContainSingle().Which.Id.Should().Be(id2);
        Restores()[0].Text.Should().Be("вторая добавка");
    }

    // ── 10. Десять одновременных Accepted — десять разных записей ───────────────────────

    [Fact]
    public async Task Journal_TenConcurrentAccepted_HasTenDistinctRecords()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var ids = Enumerable.Range(0, 10).Select(_ => NewId()).ToList();
        var texts = Enumerable.Range(0, 10).Select(i => $"уточнение {i}").ToList();

        await StartedAsync(h);
        var outcomes = await Task.WhenAll(Enumerable.Range(0, 10)
            .Select(i => Task.Run(() => h.Sut.TrySteerAsync(texts[i], ids[i]))));
        outcomes.Should().AllBeEquivalentTo(SteerOutcome.Accepted);

        h.Inner.Steers.Should().HaveCount(10, "десять принятий — десять разных id без потерь");
        h.Inner.Steers.Select(s => s.Id).Distinct().Should().HaveCount(10);

        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail([.. ids]));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Порядок принятия десяти конкурентных TrySteer не детерминирован (Task.Run), поэтому
        // проверяется множество и отсутствие дублей: «ровно один на id, без потерь и дублей».
        Restores().Should().HaveCount(10, "каждого — ровно один restore, без потерь и дублей");
        Restores().Select(r => r.Id).Distinct().Should().HaveCount(10);
        Restores().Select(r => r.Id).Should().BeEquivalentTo(ids);
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.SteersAccepted.Should().Be(10);
        p.SteersRestored.Should().Be(10);
        p.SteersLost.Should().Be(0);
    }

    // ── 11. Транскрипт не на сервере: Unsupported без записи (реальный Fallback) ─────────

    [Fact]
    public async Task Journal_TranscriptNotOnServer_IsUnsupportedWithoutRecord()
    {
        var h = BuildSut(BuildPool("acc-a"), transcriptOnServer: false);
        var id = NewId();
        await StartedAsync(h);

        (await h.Sut.TrySteerAsync("добавка локального проекта", id)).Should().Be(SteerOutcome.Unsupported,
            "доказать доставку нечем никогда — отказ Unsupported, не TurnEnded");
        h.Inner.Steers.Should().BeEmpty("без записи: inner не получил строку, которой нет в журнале");

        // Обычный ход идёт как раньше: result немедленно, без стир-держания и агрегации.
        h.Inner.Emit(Primary());
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "обычный result");
        SingleResult().Usage!.InputTokens.Should().Be(100, "без агрегации: хвоста не было");
        Restores().Should().BeEmpty();
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        Events()[0].Passport!.SteersAccepted.Should().Be(0);
    }

    // ── 12. Повторные вердикты inner/внешний — один Restored, один TailResult ───────────

    [Fact]
    public async Task Journal_RepeatedInnerOuterVerdicts_RestoreOnce()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка с повторным вердиктом", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Restores().Count == 1, "первый restore");
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id)); // поздний повтор — no-op
        await h.Sut.OnSteerVerdictAsync(VerdictCompleted(id)); // поздний «доказан» — тоже no-op
        await QuietAsync();
        Restores().Should().ContainSingle("повторный вердикт не добавляет restore");
        Downstream().OfType<ResultMessage>().Should().ContainSingle();

        // Один TailResult на попытку: агрегат = primary + один хвост (не два).
        var res = SingleResult();
        res.Usage!.InputTokens.Should().Be(150);
        res.TotalCostUsd.Should().Be(2.0);
        res.DurationMs.Should().Be(200);
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        Events()[0].Passport!.SteersRestored.Should().Be(1);
    }

    // ── 13. Restore вернул false: один Lost, одна финализация, исключения нет ───────────

    [Fact]
    public async Task Journal_RestoreReturnsFalse_CountsOneLostAndFinalizesOnce()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        lock (_restoreFails) _restoreFails.Add(id); // сервер отказал (QueueFull)

        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка, которую не приняли", id)).Should().Be(SteerOutcome.Accepted);
        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));

        // Финализация не бросает: один терминал error (потеря названа), один паспорт со Lost.
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        SingleResult().Subtype.Should().Be("error", "restore отказал — добавка потеряна честно");
        Downstream().OfType<ResultMessage>().Should().ContainSingle();
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        Events()[0].Passport!.SteersLost.Should().Be(1);
        Events()[0].Passport!.Outcome.Should().Be("failed");
    }

    // ── 14. Без стиринга: primary финализуется немедленно ───────────────────────────────

    [Fact]
    public async Task Journal_WithoutSteering_PrimaryResultSettlesImmediately()
    {
        var h = BuildSut(BuildPool("acc-a"));
        // Скрипт ДО подачи: первая попытка обязана отдать result в момент своего submit.
        h.Inner.Scripts.Enqueue(() => h.Inner.Emit(Primary()));
        var sw = Stopwatch.StartNew();
        await h.Sut.SendMessageAsync("база");

        // Никакого стир-держания: result и паспорт приходят сразу (без окна вердикта).
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result");
        sw.ElapsedMilliseconds.Should().BeLessThan(2000, "обычный ход не задерживается");
        await WaitForAsync(() => Events().Count > 0, "паспорт");

        SingleResult().Usage!.InputTokens.Should().Be(100, "без агрегации");
        Events().Should().ContainSingle();
        Events()[0].Passport!.Outcome.Should().Be("success");
        Events()[0].Passport!.SteersAccepted.Should().Be(0);
        Restores().Should().BeEmpty();
    }

    // ── 15. Две НЕдоказанные добавки: суффикс — в исходном порядке принятия ─────────────

    // Из ревью 4f2e85df (а): тест 9 держал порядок «доказанная+недоказанная» (в суффиксе одна
    // добавка — порядок в нём не наблюдаем). Здесь обе НЕдоказанные: суффикс второй попытки
    // обязан нести обе в порядке принятия («первая» раньше «второй»). Мутация «обратный порядок»
    // в BuildCarriedSuffix (unproven.Reverse()) краснит ровно этот тест.
    [Fact]
    public async Task Journal_TwoUnprovenSteers_SuffixKeepsAcceptanceOrder()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id1 = NewId();
        var id2 = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("первая добавка", id1)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("вторая добавка", id2)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id1, id2));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        h.Inner.TurnTexts[1].Should().Be("база\n\nпервая добавка\n\nвторая добавка",
            "суффикс из обеих недоказанных в исходном порядке принятия");

        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id1, id2));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        Restores().Should().HaveCount(2, "каждой недоказанной — ровно один restore");
        Restores().Select(r => r.Text).Should().BeEquivalentTo(["первая добавка", "вторая добавка"]);
    }

    // ── 16. Хвост не умножается на число добавок: один TailResult на попытку ───────────

    // Из ревью 4f2e85df (б) / PLAN-мутация ④ «TailResult на каждый id»: вердикт с двумя
    // недоказанными id и ОДНИМ хвостом. Агрегат финала — primary + ровно один хвост,
    // а не хвост на каждый id. Мутация «хвост на каждый id» в ApplyVerdict (накапливать
    // SteerTail по id вердикта) краснит ровно этот тест.
    [Fact]
    public async Task Journal_TwoUnprovenSteersWithTail_TailCountedOnceNotPerId()
    {
        var h = BuildSut(BuildPool("acc-a")); // одна подписка: ротации нет → финал с restore
        var id1 = NewId();
        var id2 = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("первая добавка", id1)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("вторая добавка", id2)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        await h.Sut.OnSteerVerdictAsync(new SteerDeliveryVerdict([], [id1, id2], Tail()));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Один хвост на попытку: usage (100+50, 50+50), cost 1.0+1.0, duration 120+80 —
        // при двух id никакой кратности.
        var res = SingleResult();
        res.Usage!.InputTokens.Should().Be(150, "хвост применён ровно один раз, не на каждый id");
        res.Usage.OutputTokens.Should().Be(100);
        res.TotalCostUsd.Should().Be(2.0);
        res.DurationMs.Should().Be(200);

        Restores().Should().HaveCount(2, "каждой недоказанной — ровно один restore");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle("финализация одна");
        var p = Events()[0].Passport!;
        p.SteersAccepted.Should().Be(2);
        p.SteersRestored.Should().Be(2);
    }

    // ── 17. Ротация не теряет расход: primary+tail сгоревшей попытки в итоговом result ──

    // W5-BLOCKERS п.2: до правки FinalizeWithSteersAsync возвращался до агрегирования, а
    // BeginAttempt обнулял PrimaryResult/SteerTail — расход первой попытки терялся (LastCostState
    // уже сдвинут, восстановить его нечем). Мутация «убрать NoteUnemitted в ветке (б)» краснит
    // ровно этот тест: итоговая сумма становится 150/100 вместо 300/200.
    [Fact]
    public async Task Journal_SteerRotation_RotatedAttemptCostFoldedIntoFinalResult()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка без доказательства", id)).Should().Be(SteerOutcome.Accepted);

        // Первая попытка: primary + хвост (реальный расход эпизода), вердикт недоказан → ротация.
        h.Inner.Emit(Primary());
        await QuietAsync();
        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        // Финал: второй вердикт тоже недоказан, ротировать нечем → restore принят → success.
        await WaitForAsync(() => secondEmitted, "второй primary обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");

        // Внешний result ровно один, и в нём обе попытки: primary+tail первой (150/100, 2.0,
        // 200 мс, api 40) + primary+tail второй (те же).
        Downstream().OfType<ResultMessage>().Should().ContainSingle("один внешний result на ход");
        var res = SingleResult();
        res.Subtype.Should().Be("success");
        res.Usage!.InputTokens.Should().Be(300);
        res.Usage.OutputTokens.Should().Be(200);
        res.TotalCostUsd.Should().Be(4.0);
        res.DurationMs.Should().Be(400);
        res.NumTurns.Should().Be(2);
        res.DurationApiMs.Should().Be(80);
    }

    // ── 18. Тот же расход доживает до Fail*-финала: исчерпание после ротации ────────────

    // Вторая попытка умирает без result → FailExhausted. Его синтетический error раньше нёс
    // нули: расход сгоревшей стир-ротации терялся вовсе. Мутация «убрать складывание в
    // FailExhausted» краснит ровно этот тест.
    [Fact]
    public async Task Journal_SteerRotationThenExhaustion_RotatedCostFoldedIntoErrorResult()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка, которой не везёт", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(Primary());
        await QuietAsync();
        h.Inner.Scripts.Enqueue(() => h.Inner.Emit(new ExitedMessage(h.Inner.SubmittedTurnSeq)));
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id)); // с хвостом: он тоже часть расхода
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финал исчерпания");
        var res = SingleResult();
        res.Subtype.Should().Be("error", "исчерпание — честный error");
        res.Usage!.InputTokens.Should().Be(150, "primary+tail ротированной попытки");
        res.Usage.OutputTokens.Should().Be(100);
        res.TotalCostUsd.Should().Be(2.0);
        Restores().Should().ContainSingle().Which.Id.Should().Be(id, "restore до терминала — прежний порядок");
    }

    // ── 19. «Стоп» — терминальный Cancelled недоказанных, отдельно от Lost ──────────────

    // W5-BLOCKERS п.3: раньше «Стоп» оставлял журнал с Accepted без исхода (Accepted=N,
    // Restored=0, Lost=0) — инвариант «без потерь» на прерванном ходу был неразличим.
    // Автоматического восстановления новым ходом нет по-прежнему (прежняя семантика).
    // Мутация «убрать MarkUnprovenCancelled» краснит ровно этот тест.
    [Fact]
    public async Task Journal_UserStop_MarksUnprovenSteersCancelledNotLost()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка, прерванная стопом", id)).Should().Be(SteerOutcome.Accepted);

        // «Стоп» посреди ожидания терминала попытки: linked-токен рвёт ожидание,
        // терминальный Exited отдаёт сам фолбэк (прежний контракт interrupt).
        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersAccepted.Should().Be(1);
        p.SteersCancelled.Should().Be(1, "терминальный исход недоказанного — отдельно от Lost");
        p.SteersLost.Should().Be(0, "отказа восстановления не было");
        p.SteersRestored.Should().Be(0, "после «Стоп» никто не начинает восстановление сам");
        Restores().Should().BeEmpty("шов восстановления на этом пути не зовётся");
    }

    // ── 20. «Стоп» после ротации: расход сгоревшей попытки в внешнем result (ревью п.4) ───

    // Ревью W5-BLOCKERS (Minor 4): SettleAsync отдавал задержанный result как есть. После
    // стир-ротации Unemitted держит расход предыдущей попытки, а LastCostState уже сдвинут —
    // на пути «Стоп» ход выходил недосчитанным. Та же сумма, что в Fail*: исход задержанного
    // result не трогается. Мутация «убрать сложение в SettleAsync» краснит ровно этот тест:
    // 100/50 вместо 250/150.
    [Fact]
    public async Task Journal_SteerRotationThenUserStop_RotatedCostFoldedIntoSettledResult()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка, которой не везёт", id)).Should().Be(SteerOutcome.Accepted);

        // Первая попытка: primary + хвост, вердикт недоказан → ротация: их расход (150/100,
        // 2.0, 200 мс, api 40) идёт в Unemitted.
        h.Inner.Emit(Primary());
        await QuietAsync();
        h.Inner.Scripts.Enqueue(() => h.Inner.Emit(Primary()));
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        // Primary второй попытки задержан под живым журналом; «Стоп» посреди ожидания —
        // SettleAsync выпускает задержанный терминал.
        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "result прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        // Единственный внешний result: primary второй попытки (100/50, 1.0, 120, api 10)
        // + сгоревшая попытка (150/100, 2.0, 200, api 40).
        Downstream().OfType<ResultMessage>().Should().ContainSingle("один внешний result на ход");
        var res = SingleResult();
        res.Subtype.Should().Be("success", "чужой расход не маскирует исход");
        res.Usage!.InputTokens.Should().Be(250);
        res.Usage.OutputTokens.Should().Be(150);
        res.TotalCostUsd.Should().Be(3.0);
        res.DurationMs.Should().Be(320);
        res.DurationApiMs.Should().Be(50);

        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersCancelled.Should().Be(1);
    }

    // ── 21. «Стоп» не снимает доказанное: uuid в транскрипте → Durable (ревью п.5) ────────

    // Ревью W5-BLOCKERS (Minor 5): MarkUnprovenCancelled не сверялся с доказательством —
    // доставленное (uuid в точном транскрипте) уточнение попадало в SteersCancelled, хотя
    // та же сверка (MarkUnprovenDurable) стоит перед суффиксом в BuildCarriedSuffix.
    // Мутация «убрать сверку в MarkUnprovenCancelled» краснит ровно этот тест: 1 вместо 0.
    [Fact]
    public async Task Journal_UserStopWithProofInTranscript_DurableNotCancelled()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("доставленная добавка", id)).Should().Be(SteerOutcome.Accepted);

        // Доказательство на диске ДО «Стопа»: user-запись с этим uuid в точном пути профиля.
        WriteProof(h, id);

        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersAccepted.Should().Be(1);
        p.SteersCancelled.Should().Be(0, "доставленное уточнение не может быть снято «Стоп»");
        p.SteersLost.Should().Be(0);
        p.SteersRestored.Should().Be(0);
        Restores().Should().BeEmpty("шов восстановления на этом пути не зовётся");
    }

    // ── 22. Ротация с доказательством в перенесённом транскрипте: Durable, без суффикса (P2) ──

    // A принял уточнение, но вердикт A — Unproven (хвоста inner не дал): queued-запись уже в
    // транскрипте A. Ротация переносит транскрипт в профиль B, и preflight перед попыткой B
    // видит доказательство в перенесённом файле (batch-проба, три формы): запись Durable,
    // текст не добавляется в попытку B, replay и restore нет; второй вердикт от B не ждётся —
    // журнала с недоказанными записями нет, и B завершается одна success.
    // Мутации «убрать preflight-Durable» и «принимать только user.uuid» краснят этот тест.
    [Fact]
    public async Task Journal_RotationWithQueuedProofInMovedTranscript_RecordDurableNotCarried()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("уточнение, доказанное в очереди CLI", id)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(ApiErr("500"));
        await QuietAsync();
        // Доказательство на диске до переноса: queued-запись в транскрипте A (вердикт Unproven —
        // хвоста inner не видел).
        WriteQueuedProof(h, id);

        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        h.Inner.TurnTexts[1].Should().Be("база", "доказанное в A после переноса не добавляется в текст B");
        h.Inner.Steers.Should().ContainSingle("старый id в B не регистрируется заново: только исходное принятие");
        Restores().Should().BeEmpty("restore нечего: запись Durable");

        await WaitForAsync(() => secondEmitted, "primary B обработан");
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(),
            "финальный success без второго вердикта от B");
        SingleResult().Subtype.Should().Be("success");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("success");
        p.SteersAccepted.Should().Be(1);
        p.SteersReplayed.Should().Be(0, "доказательство в перенесённом файле — не повод нести текст");
        p.SteersRestored.Should().Be(0);
        p.SteersLost.Should().Be(0);
    }

    // ── 23. Контроль истинно недоказанного: суффикс ровно один раз, restore ровно один (P2) ──

    // Та же ротация, что в 22, но у второй добавки доказательства нет вовсе: она доезжает
    // текстом попытки B ровно один раз (не дважды, без дублей), а при исчерпании попыток
    // (B успешна, но ротировать некому) восстановлена ровно один раз. Доказанное не несётся:
    // инвариант «не теряется и не дублируется» на одной линии.
    [Fact]
    public async Task Journal_RotationTrueUnproven_CarriedOnceRestoredOnce()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b"));
        var idProven = NewId();
        var idUnproven = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("уточнение, доказанное в очереди", idProven)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("истинно недоказанное", idUnproven)).Should().Be(SteerOutcome.Accepted);

        h.Inner.Emit(ApiErr("500"));
        await QuietAsync();
        WriteQueuedProof(h, idProven); // доказательство на диске — только у первой

        var secondEmitted = false;
        h.Inner.Scripts.Enqueue(() => { h.Inner.Emit(Primary()); secondEmitted = true; });
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(idProven, idUnproven));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        // Суффикс — только из истинно недоказанной, ровно один раз: доказанной в нём нет.
        h.Inner.TurnTexts[1].Should().Be("база\n\nистинно недоказанное");
        h.Inner.TurnTexts.Should().HaveCount(2, "третьей попытки, нёсшей бы текст второй раз, нет");

        await WaitForAsync(() => secondEmitted, "primary B обработан");
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(idUnproven));
        await WaitForAsync(() => Downstream().OfType<ResultMessage>().Any(), "финальный result");
        SingleResult().Subtype.Should().Be("success", "restore принят — потери нет");

        Restores().Should().ContainSingle().Which.Id.Should().Be(idUnproven,
            "истинно недоказанное восстановлено ровно один раз при исчерпании попыток");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.SteersAccepted.Should().Be(2);
        p.SteersReplayed.Should().Be(1, "перенос — один раз на id");
        p.SteersRestored.Should().Be(1);
        p.SteersLost.Should().Be(0);
    }

    // ── 24. «Стоп» и пришедшее queued-доказательство: Durable, не Cancelled, replay нет (P2) ──

    // Та же семантика, что в 21 (доказанное «Стоп» не снимает), но доказательство — queued-
    // формы: batch-проба видит его на терминальном учёте.Rotация не случалась — суффикса нет.
    // Мутация «принимать только user.uuid» краснит этот тест.
    [Fact]
    public async Task Journal_UserStopWithLateQueuedProof_DurableNotCancelledNoReplay()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("уточнение, прерванное до вердикта", id)).Should().Be(SteerOutcome.Accepted);

        // Доказательство появилось между принятием и «Стопом»: queued-запись в текущем профиле.
        WriteQueuedProof(h, id);

        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersAccepted.Should().Be(1);
        p.SteersCancelled.Should().Be(0, "доказательство к моменту «Стоп» — Durable, не Cancelled");
        p.SteersReplayed.Should().Be(0, "переноса не было: доказательство прямое");
        p.SteersRestored.Should().Be(0);
        p.SteersLost.Should().Be(0);
        Restores().Should().BeEmpty("шов восстановления на этом пути не зовётся");
    }

    // ── 25. Гонка preflight/«Стоп»/вердикта: журнал цельный, терминальное не reopened (P2) ───

    // Файловая проба — вне лока turn.Sync, переходы и проверка ещё-допустимого состояния — под
    // ним. Прямые одновременные вызовы двух preflight, «Стопа» и вердикта на одном наборе id
    // не рвут журнал и не оставляют записи нетронутой; опоздавшее применение пробы после
    // терминального перехода ничего не reopened (проверка состояния под локом).
    // Мутация «снять turn.Sync» краснит фазу гонки (рваный список/потерянные переходы),
    // мутация «снять проверку состояния под локом» — фазу «после «Стопа»» и «после вердикта».
    [Fact]
    public async Task Journal_RacePreflightsStopVerdict_JournalConsistentNoReopenAfterTerminal()
    {
        var h = BuildSut(BuildPool("acc-a"));
        await StartedAsync(h);

        var sutType = typeof(FallbackLlmSessionAdapter);
        var turn = sutType.GetField("_turn", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(h.Sut)!;
        var markCancelled = sutType.GetMethod("MarkUnprovenCancelled", BindingFlags.NonPublic | BindingFlags.Instance)!;
        var buildSuffix = sutType.GetMethod("BuildCarriedSuffix", BindingFlags.NonPublic | BindingFlags.Instance)!;

        // Фаза 1 — гонка: два preflight + «Стоп» + вердикт на одном наборе id одновременно.
        // Под turn.Sync переходы строго сериализованы, а «Стоп» терминален для Ac/Car:
        // итог — все race-id Cancelled, независимо от порядка входа (префикс не reopened
        // закрытого, «Стоп» добирает то, что префикс нёс). Без лока параллельные обходы и
        // записи в один список рвутся: часть записей остаётся Carried (потерянный терминальный
        // переход) или обход бросает. Окно гонки держит целенаправленный шум: параллельно идут
        // новые принятия (Add в тот же список), и каждый шаг гонки застает движущийся журнал.
        var raceIds = Enumerable.Range(0, 200).Select(_ => NewId()).ToList();
        var verdictId = NewId();
        var noiseIds = Enumerable.Range(0, 4000).Select(_ => NewId()).ToList();
        foreach (var id in raceIds.Concat([verdictId]))
            (await h.Sut.TrySteerAsync($"уточнение гонки {id}", id)).Should().Be(SteerOutcome.Accepted);

        var faults = new List<Exception>();
        var noise = new Thread(() =>
        {
            try { foreach (var id in noiseIds) h.Sut.TrySteerAsync("шум", id).GetAwaiter().GetResult(); }
            catch (Exception ex) { faults.Add(ex); }
        }) { IsBackground = true };
        noise.Start();
        try
        {
            await Task.WhenAll(
                Task.Run(() => buildSuffix.Invoke(h.Sut, [turn, "база"])),
                Task.Run(() => buildSuffix.Invoke(h.Sut, [turn, "база"])),
                Task.Run(() => markCancelled.Invoke(h.Sut, [turn])),
                Task.Run(() => h.Sut.OnSteerVerdictAsync(VerdictCompleted(verdictId))));
        }
        catch (Exception ex) { faults.Add(ex); }
        noise.Join();

        faults.Should().BeEmpty("одновременные переходы под turn.Sync не рвут журнал и не бросают");

        var steers = (System.Collections.IList)turn.GetType().GetField("Steers")!.GetValue(turn)!;
        steers.Count.Should().Be(raceIds.Count + 1 + noiseIds.Count, "записи не теряются и не плодятся");
        // «Стоп» терминален: ни одна запись гонки не пережила её в Carried и не осталась Accepted.
        foreach (var id in raceIds)
            StateOf(turn, id).Should().Be("Cancelled");

        // Фаза 2 — «после «Стопа»»: доказательство пришло, пока читался файл. Запись, закрытую
        // «Стопом», preflight не reopened и её текст не несёт.
        var stopId = NewId();
        (await h.Sut.TrySteerAsync("после стопа", stopId)).Should().Be(SteerOutcome.Accepted);
        markCancelled.Invoke(h.Sut, [turn]);
        StateOf(turn, stopId).Should().Be("Cancelled");
        buildSuffix.Invoke(h.Sut, [turn, "база"]).Should().BeNull("текст закрытой «Стопом» записи не уезжает в попытку");
        StateOf(turn, stopId).Should().Be("Cancelled", "опоздавшая проба не reopened терминальное состояние");

        // Фаза 3 — «после вердикта»: Durable остаётся Durable и не несётся, и «Стоп» потока
        // его не снимает.
        var durId = NewId();
        (await h.Sut.TrySteerAsync("после вердикта", durId)).Should().Be(SteerOutcome.Accepted);
        await h.Sut.OnSteerVerdictAsync(VerdictCompleted(durId));
        buildSuffix.Invoke(h.Sut, [turn, "база"]).Should().BeNull("доказанное не переносится повторно");
        StateOf(turn, durId).Should().Be("Durable");

        h.Sut.Interrupt(); // «Стоп» самого потока: терминальный учёт оставшихся
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        StateOf(turn, durId).Should().Be("Durable", "«Стоп» потока не reopened доказанное");
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersAccepted.Should().Be(raceIds.Count + 1 + noiseIds.Count + 2, "все принятые записи живы до конца хода");
        p.SteersRestored.Should().Be(0, "после «Стоп» никто не начинает восстановление сам");
        p.SteersLost.Should().Be(0);
    }

    // ── 26. Поздняя проба на закрытой записе: «Стоп» терминален и при доказательстве на диске (P2-доработка) ──
    //
    // P2 перенёс файловую пробу за пределы turn.Sync: открылось реальное окно, где опоздавшее
    // доказательство встречается с уже закрытой записью. Гонка 25 это окно не проверяет: на её
    // диске нет ни одного доказательства — hasProof ложна всегда, и проверка состояния под
    // локом ни разу не срабатывает. Здесь окно смоделировано прямо: «Стоп» закрыл запись ДО
    // появления доказательства на диске, а результат пробы, вернувшей этот id, применяется
    // к уже закрытой записи — тот же путь, что у опоздавшего ответа пробы в гонке
    // (снимок под локом → файл вне лока → применение под локом). Guard «не reopened
    // терминального состояния» в MarkUnprovenDurable (2952-2956):
    // позднее доказательство переводит Accepted/Carried в Durable и не трогает Cancelled —
    // терминальный исход и метрика уже посчитаны. Мутация «снять r.State is Accepted or Carried»
    // краснит ровно этот тест: запись стала бы Durable.
    [Fact]
    public async Task Journal_LateProofAfterStop_RecordStaysCancelledNotReopened()
    {
        var h = BuildSut(BuildPool("acc-a"));
        var idClosed = NewId();
        var idOpen = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("закрытая стопом", idClosed)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("ещё не доказанная", idOpen)).Should().Be(SteerOutcome.Accepted);

        var sutType = typeof(FallbackLlmSessionAdapter);
        var turn = sutType.GetField("_turn", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(h.Sut)!;
        var markCancelled = sutType.GetMethod("MarkUnprovenCancelled", BindingFlags.NonPublic | BindingFlags.Instance)!;
        var buildSuffix = sutType.GetMethod("BuildCarriedSuffix", BindingFlags.NonPublic | BindingFlags.Instance)!;

        // «Стоп» при пустом диске: обе записи — терминальный Cancelled (тот же путь, что в 19).
        markCancelled.Invoke(h.Sut, [turn]);
        StateOf(turn, idClosed).Should().Be("Cancelled");
        StateOf(turn, idOpen).Should().Be("Cancelled");

        // CLI дописал queued-доказательство ПОСЛЕ терминального перехода (файл — вне лока):
        // прямая проба тем же снимком id, что брался под локом, — окно между снимком и применением.
        WriteQueuedProof(h, idClosed);
        var lateProof = TranscriptProbe.FindSteerProofIds(
            Path.Combine(h.ProfileRoot, "projects", Flatten(h.Cwd), CsId + ".jsonl"), [idClosed]);
        lateProof.Should().Contain(idClosed, "доказательство на диске — проба вернула бы этот id");

        // Применение опоздавшего результата пробы к закрытой записи (тот же переход, что в гонке:
        // turn.MarkUnprovenCancelled под локом вызывающего): guard не выпускает её из
        // терминального состояния.
        var turnSync = turn.GetType().GetField("Sync")!.GetValue(turn)!;
        var turnMarkCancelled = turn.GetType()
            .GetMethod("MarkUnprovenCancelled", BindingFlags.Public | BindingFlags.Instance)!;
        lock (turnSync) turnMarkCancelled.Invoke(turn, [(Func<string, bool>)(s => lateProof.Contains(s))]);
        StateOf(turn, idClosed).Should().Be("Cancelled",
            "опоздавшее доказательство не reopened закрытую «Стопом»: Durable — только для Accepted/Carried");

        // Текст закрытой записи не уезжает в попытку: суффикс пуст, состояние не изменилось.
        buildSuffix.Invoke(h.Sut, [turn, "база"]).Should().BeNull("текст Cancelled-записи не переносится");
        StateOf(turn, idClosed).Should().Be("Cancelled");

        // Живой поток поверх смоделированного окна: «Стоп» хода ничего не переписывает —
        // записи уже терминальные, суффикса и restore нет.
        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");
        StateOf(turn, idClosed).Should().Be("Cancelled", "«Стоп» потока не переписывает уже посчитанный Cancelled");
        StateOf(turn, idOpen).Should().Be("Cancelled");

        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted");
        p.SteersAccepted.Should().Be(2);
        p.SteersCancelled.Should().Be(2, "обе записи посчитаны «Стопом»; опоздавшая проба ничего не изменила");
        p.SteersReplayed.Should().Be(0, "текст закрытой записи не уезжал в попытку");
        p.SteersRestored.Should().Be(0);
        p.SteersLost.Should().Be(0);
        Restores().Should().BeEmpty("шов восстановления на этом пути не зовётся");
    }

    // ── 27. Гонка записи и проверки недоказанных: обход под turn.Sync (P5) ───────────────
    //
    // Финальная сверка 08d03b85 (P5): гейты проверки недоказанных перечисляли журнал без
    // turn.Sync, а запись в TrySteerAsync идёт под ним. Замер на .NET 10 (отдельный
    // прогон, /tmp/enumrace): LINQ Any/Where/Count по List не бросает «Collection was
    // modified» на параллельном Add — есть list-fast-path без проверки версии; бросает
    // только прямой enumerator. Опасность без лока — не исключение, а torn-читание:
    // свежий Add может быть не виден → недоказанная добавка молча не доезжает.
    // Поэтому тест держит ровно то, что различает лок, детерминированно:
    //   1) взаимное исключение: пока чужой поток держит turn.Sync, обход не проходит;
    //   2) живой поток: параллельные принятия и путь суффикса — без исключений, каждая
    //      принятая запись жива в журнале, суффикс доезжает до текста попытки.
    // Мутация «убрать lock из HasUnprovenSteers» краснит ровно этот тест — на фазе 1.
    [Fact]
    public async Task Journal_RaceNoteAndUnprovenCheck_GatesUnderSyncNoEnumerationBreak()
    {
        var h = BuildSut(BuildPool("acc-a", "acc-b")); // две подписки: путь ротации доступен
        var turn = typeof(FallbackLlmSessionAdapter)
            .GetField("_turn", BindingFlags.NonPublic | BindingFlags.Instance)!;

        await StartedAsync(h);
        var turnObj = turn.GetValue(h.Sut)!;
        var turnSync = turnObj.GetType().GetField("Sync")!.GetValue(turnObj)!;
        var turnHasUnproven = turnObj.GetType().GetMethod("HasUnprovenSteers", BindingFlags.Public | BindingFlags.Instance)!;

        // Фаза 1 — взаимное исключение обхода и записи. Чужой поток держит turn.Sync;
        // обход под локом обязан ждать его освобождения (Monitor реентерабелен — это
        // проверка чужого потока, не того же). Без лока обход прошёл бы мгновенно.
        var holding = new ManualResetEventSlim();
        var holder = new Thread(() => { lock (turnSync) { holding.Set(); Thread.Sleep(150); } }) { IsBackground = true };
        holder.Start();
        holding.Wait();
        var gateTask = Task.Run(() => turnHasUnproven.Invoke(turnObj, []));
        (await Task.WhenAny(gateTask, Task.Delay(50)) == gateTask)
            .Should().BeFalse("обход ждёт turn.Sync, пока его держит чужой поток");
        holder.Join();
        // Лок освобождён — тот же обход проходит сразу и не бросает.
        (await Task.WhenAny(gateTask, Task.Delay(2000)) == gateTask)
            .Should().BeTrue("после освобождения лока обход проходит");
        var secondGate = Task.Run(() => turnHasUnproven.Invoke(turnObj, []));
        (await Task.WhenAny(secondGate, Task.Delay(2000)) == secondGate)
            .Should().BeTrue("повторный обход после освобождения лока проходит");

        // Фаза 2 — живой поток: параллельные принятия (под turn.Sync) и путь суффикса
        // (гейт перед попыткой). Primary с ошибкой держится под живым журналом; вердикт
        // даёт ротацию; вторая попытка начинается при работающих принятиях.
        var noiseIds = new System.Collections.Concurrent.ConcurrentBag<string>();
        var stopNoise = false;
        var noise = new Thread(() =>
        {
            try
            {
                while (!stopNoise)
                {
                    var id = NewId();
                    if (h.Sut.TrySteerAsync("шум", id).GetAwaiter().GetResult() == SteerOutcome.Accepted)
                        noiseIds.Add(id);
                }
            }
            catch (Exception) { /* конец теста — шум не нужен */ }
        }) { IsBackground = true };
        noise.Start();
        await Task.Delay(50); // до начала потока — уже есть принятые записи в журнале

        h.Inner.Emit(ApiErr("500"));
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail("verdict-id"));
        await WaitForAsync(() => h.Inner.Attempts.Count == 2, "вторая попытка после вердикта");

        // Путь гейта подтверждён фактом: суффикс недоказанной записи в тексте попытки.
        h.Inner.TurnTexts[1].Should().StartWith("база\n\n").And.Contain("шум",
            "недоказанные перенесены в текст попытки: обход увидел живой журнал");

        stopNoise = true;
        noise.Join();

        // Закрытие хода «Стопом»: журнал дособран, счёт сравним.
        h.Sut.Interrupt();
        await WaitForAsync(() => Downstream().OfType<ExitedMessage>().Any(), "терминал прерванного хода");
        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        var steers = (System.Collections.IList)turnObj.GetType().GetField("Steers")!.GetValue(turnObj)!;
        steers.Count.Should().Be(noiseIds.Count, "принятые записи не теряются и не множатся");
        var ids = new HashSet<string>(Enumerable.Range(0, steers.Count)
            .Select(i => (string)steers[i]!.GetType().GetProperty("SteerId")!.GetValue(steers[i])!));
        foreach (var id in noiseIds)
            ids.Should().Contain(id, "каждая принятая запись жива в журнале до конца хода");
        foreach (var r in steers)
        {
            var state = r.GetType().GetProperty("State")!.GetValue(r)!.ToString()!;
            state.Should().NotBe("Accepted").And.NotBe("Carried",
                "«Стоп» закрыл недоказанное: живых записей после гонки не осталось");
        }
    }

    // ── R1-3. Fenced-путь фолбэка: только поддерживающий inner, без отката на legacy ──

    // Внутренний адаптер этого каркаса (FakeSteerInner) fence НЕ реализует: fenced-добавка
    // обязана получить Unsupported, а старый двухаргументный путь не зовётся вовсе. Иначе
    // добавка, прицеленная в auto-ход исполнителя, потеряла бы привязку к номеру хода и могла
    // уехать в следующий (или в прогон после ротации). Ход запущен: без него legacy-путь
    // вернул бы TurnEnded, не дойдя до inner, и «старый метод не вызван» не проверялось бы.
    [Fact]
    public async Task Fallback_FencedSteer_Unsupported_NoLegacyCall()
    {
        var h = BuildSut(BuildPool("acc-a"));
        await StartedAsync(h);

        var fenced = (ITurnFencedSteeringAdapter)h.Sut;
        (await fenced.TrySteerAsync("fenced-добавка", NewId(), h.Inner.SubmittedTurnSeq))
            .Should().Be(SteerOutcome.Unsupported, "inner fence не поддерживает");

        h.Inner.Steers.Should().BeEmpty("старый двухаргументный путь не зовётся");
        h.Inner.Attempts.Should().ContainSingle("нового хода не начато");
        Downstream().OfType<ResultMessage>().Should().BeEmpty("ход не завершён и не перезапущен");
    }

    // ── R3-B1. «Стоп» в await-окне пробы StepLocalDownAsync стир-ротации ───────────────────

    // Ревью B3 круг 3, Blocker 1: внутренняя проверка resolve при «Стоп» возвращает
    // (null, chainIndex) — а вызывающий FinalizeWithSteersAsync трактует этот null как
    // «кандидатов нет»: недоказанные стир ресторятся в очередь (RestoreUnprovenAsync) и ход
    // закрывается SteerFinalization.Completed → success. Честный interrupted: внешний тест
    // на РЕАЛЬНОМ await-моменте пробы внутри ротации (probe-гейт на локальном шаге цепочки,
    // пул из одного аккаунта — пул-уровень ротации исключён). Ассерты: Outcome=interrupted
    // (не success), учёт отмены (SteersCancelled=1), рестор ноль, маркера и второй попытки нет.
    // Мутация «убрать внешнюю проверку после resolve на пути ротации» краснит этот тест:
    // Outcome=success, SteersRestored=1, вызовы RestoreSteer есть.
    [Fact]
    public async Task Journal_SteerRotationStopInProbeWindow_InterruptedWithoutRestore()
    {
        var gate = new TaskCompletionSource<LocalProbeOutcome>(
            TaskCreationOptions.RunContinuationsAsynchronously);
        var probe = new GatedLocalProbe("local-qwen", gate);
        var h = BuildSut(BuildPool("acc-a"), chain: ["sonnet", "qwen38-27b"], localProbe: probe);
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка без доказательства", id)).Should().Be(SteerOutcome.Accepted);

        // Попытка 1 успешна; под живым журналом терминал держится и ждёт вердикт.
        h.Inner.Emit(Primary());
        await QuietAsync();
        Events().Should().BeEmpty("терминал держится под живым журналом");
        Restores().Should().BeEmpty();

        // Вердикт недоказан → FinalizeWithSteersAsync → стир-ротация: проба висит на gate.
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => probe.Entered,
            "проба StepLocalDownAsync висит в окне стир-ротации");

        // «Стоп» приходит ВНУТРИ await-окна — resolve вернёт (null, chainIndex).
        h.Sut.Interrupt();
        gate.TrySetResult(LocalProbeOutcome.Alive);

        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted",
            "честное прерывание вместо success-финала после «Стоп» в окне ротации");
        p.SteersCancelled.Should().Be(1, "терминальный исход недоказанного — отдельно от Lost");
        p.SteersRestored.Should().Be(0, "после «Стоп» рестор не начинается сам");
        p.SteersLost.Should().Be(0, "отказа восстановления не было");
        Restores().Should().BeEmpty("недоказанные стир не ресторятся в очередь");
        h.Inner.Attempts.Should().ContainSingle("ротация не выполнена: второй попытки нет");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
            "прерванный ход не оставляет маркер provider_switched");
        Downstream().OfType<ResultMessage>().Should().ContainSingle(
            "единственный внешний result — задержанный терминал выпущен SettleAsync");
        SingleResult().Subtype.Should().Be("success", "исход задержанного result не маскируется");
    }

    // ── R4-B1. «Стоп» в await-окне restore стир-финализации (ветка (в)) ────────────────────

    // Дельта-проверка B3 круг 4, blocker: «Стоп», пришедший пока FinalizeWithSteersAsync
    // висел в await RestoreUnprovenAsync, не перепроверялся — ход закрывался
    // SteerFinalization.Completed → success, а недоказанная добавка закрывалась Restored
    // (FACT копии мутаций: Outcome=success RESTORED=1 CANCELLED=0). Честный interrupted:
    // внешний тест на РЕАЛЬНОМ await-моменте restore-шва (гейт на RestoreSteer; пул из
    // одного аккаунта — ротация исключена, ход доходит до ветки (в)). Ассерты:
    // Outcome=interrupted (не success), учёт отмены (SteersCancelled=1), Restored=0,
    // Lost=0, маркера и второй попытки нет. Мутация «убрать проверку после restore»
    // краснит по Outcome=success; мутация «убрать guard перехода в RestoreUnprovenAsync»
    // — по Restored=1/CANCELLED=0.
    [Fact]
    public async Task Journal_SteerFinalizeStopInRestoreWindow_InterruptedNotRestored()
    {
        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var h = BuildSut(BuildPool("acc-a"), restoreGate: gate);
        var id = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("добавка без доказательства", id)).Should().Be(SteerOutcome.Accepted);

        // Попытка 1 успешна; под живым журналом терминал держится и ждёт вердикт.
        h.Inner.Emit(Primary());
        await QuietAsync();
        Events().Should().BeEmpty("терминал держится под живым журналом");
        Restores().Should().BeEmpty();

        // Вердикт недоказан → FinalizeWithSteersAsync → ветка (в): restore-шов висит на gate.
        await h.Sut.OnSteerVerdictAsync(VerdictUnproven(id));
        await WaitForAsync(() => Restores().Count == 1,
            "restore-шов висит в await-окне стир-финализации");

        // «Стоп» приходит ВНУТРИ await-окна restore — до сборки held и возврата Completed.
        h.Sut.Interrupt();
        gate.TrySetResult(true);

        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("interrupted",
            "честное прерывание вместо success-финала после «Стоп» в окне restore");
        p.SteersCancelled.Should().Be(1, "терминальный исход недоказанного — отдельно от Lost");
        p.SteersRestored.Should().Be(0, "«Стоп» не закрывает запись Restored — рестор после остановки не будет");
        p.SteersLost.Should().Be(0, "отказа восстановления не было");
        Restores().Should().ContainSingle("шов зван ровно один раз: окно было внутри него, повторов нет");
        h.Inner.Attempts.Should().ContainSingle("ротация не выполнялась: ход закрыт прерыванием");
        Downstream().OfType<ProviderSwitchedMessage>().Should().BeEmpty(
            "прерванный ход не оставляет маркер provider_switched");
        Downstream().OfType<ResultMessage>().Should().ContainSingle(
            "единственный внешний result — задержанный терминал выпущен SettleAsync");
        SingleResult().Subtype.Should().Be("success", "исход задержанного result не маскируется");
    }

    // ── R4 хвосты (Minor 1–4). «Стоп» в окне restore у Fail*-финализатора ──────────────────

    // Дельта-проверка B3 круг 4, Minor 3: тест выше (Journal_SteerFinalizeStopInRestoreWindow...)
    // идёт через FinalizeWithSteersAsync (ветка (в)) и с одной записью не различает
    // break/continue в RestoreUnprovenAsync: шов зван один раз и запись закрыта Cancelled —
    // break и continue дают одно и то же наблюдение. Многострочный сценарий под
    // Fail*-финализатором (FailClosedAsync: ошибка доставки на пуле из одного аккаунта —
    // ротации нет, attempted.Count==1), «Стоп» в окне ПЕРВОГО restore-колбэка. Проверка
    // ПЕРЕД колбэком не заведена (Minor 2, альтернатива «фиксировать решение»): она
    // недостижима — «Стоп», известный до входа в restore-цикл, перехватывают проверки
    // главного цикла, до restore доходит только «Стоп» из await-окна самого колбэка, и его
    // ловит break ПОСЛЕ await. Ожидание: шов зван ровно один раз (break после await:
    // вторая итерация не заводит НОВОЙ доставки; continue не прерывал бы цикл — шов звался
    // бы и для id2), обе записи закрыты терминальным Cancelled учётчиком обёртки
    // RestoreUnprovenBeforeTerminalAsync (Minor 1), Restored/Lost не заводятся (Blocker
    // круга 4). Ход — честный failed-финал Fail*-пути: у Fail* после restore нет проверок
    // прерывания, error-терминал выпускается как есть.
    // Мутации, которые краснит тест:
    //   • break→continue в after-await-проверке RestoreUnprovenAsync (Blocker круга 4):
    //     continue не прерывает цикл — вторая итерация зовёт шов для id2,
    //     Restores().Count == 2 (ContainSingle красный); переходы Restored/Lost и паспорт
    //     при этом НЕ меняются — transition пропускается и при continue (Cancelled=2,
    //     Restored=0 в обоих вариантах);
    //   • убрать after-await-проверку целиком: id1 закрывается Restored (переход заведётся
    //     после gate), id2 ресторится следом — SteersRestored=1 (красный) и второй вызов шва;
    //   • убрать учёт обёртки (Minor 1): обе записи замирают в Accepted, SteersCancelled=0.
    [Fact]
    public async Task Journal_FailClosedStopInRestoreWindow_MultiSteer_CancelsAllByWrapper()
    {
        var gate = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var h = BuildSut(BuildPool("acc-a"), restoreGate: gate);
        var id1 = NewId();
        var id2 = NewId();
        await StartedAsync(h);
        (await h.Sut.TrySteerAsync("первая недоказанная добавка", id1)).Should().Be(SteerOutcome.Accepted);
        (await h.Sut.TrySteerAsync("вторая недоказанная добавка", id2)).Should().Be(SteerOutcome.Accepted);

        // Ошибка доставки на одноаккаунтном пуле: классификация ProviderError, кандидатов
        // ротации нет (attempted.Count==1) → FailClosedAsync. Primary отказа при живом
        // журнале держится до вердикта: отдаём «недоказан» — обе записи остаются в
        // Accepted, попытка разрешается, Fail* идёт в restore. Шов restore на gate:
        // первую недоказанную добавку колбэк держит в await-окне.
        h.Inner.Emit(ApiErr("500"));
        await QuietAsync();
        Downstream().OfType<ResultMessage>().Should().BeEmpty("primary отказа держится под живым журналом");
        await h.Sut.OnSteerVerdictAsync(VerdictUnprovenNoTail(id1, id2));
        await WaitForAsync(() => Restores().Count == 1,
            "restore-шов висит в await-окне Fail*-финализатора");

        // «Стоп» приходит ВНУТРИ await-окна первого restore-колбэка — break ПОСЛЕ await:
        // Restored/Lost не заводятся, остальные записи цикла не ресторятся.
        h.Sut.Interrupt();
        gate.TrySetResult(true);

        await WaitForAsync(() => Events().Count > 0, "turn/completed");

        Events().Should().ContainSingle();
        var p = Events()[0].Passport!;
        p.Outcome.Should().Be("failed",
            "Fail*-финализатор сам терминал хода: честный error-финал, не interrupted");
        p.SteersCancelled.Should().Be(2,
            "обе записи закрыты учётчиком обёртки (Minor 1), а не замирают в Accepted");
        p.SteersRestored.Should().Be(0, "«Стоп» не закрывает запись Restored");
        p.SteersLost.Should().Be(0, "отказа восстановления не было");
        Restores().Should().ContainSingle("break после await: вторая итерация не заводит доставку для id2");
        Restores()[0].Id.Should().Be(id1, "ресторился только id1: id2 после break не ресторится");
        h.Inner.Attempts.Should().ContainSingle("ротации на одноаккаунтном пуле нет");
        Downstream().OfType<ResultMessage>().Should().ContainSingle(
            "Fail*-финал выпускает error-терминал");
        SingleResult().Subtype.Should().Be("error", "P29: финал ошибки — error, не finished");
    }
}
