using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.Claude;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// HarnessFenceTests — шаг H2E фичи «Сменные харнессы CCS» (задача 00b21c99):
// допуск действий, доставка и изоляция запуска. Инварианты, которые держат тесты файла:
//  c1 — запуск/реюз пилотного движка (HarnessLaunchPolicy.RefuseLaunch в Compose,
//       TurnLaunchContextFactory) блокируется ДО побочного эффекта: флаг
//       alternate-harnesses выключен, область доступа (владелец/проект/корень/персона)
//       сменилась, изоляция недоступна (запасного старта на хосте пилоту нет) или
//       политика отказала — адаптер не создаётся (ноль запусков), чат не остаётся
//       в реестре. Эталонный claude-code политикой НЕ ослаблен и гейтом не покрыт;
//  c2 — цепочка DecideToolPermission: отказ, запреты проекта/вики, гард координатора
//       и персона СИЛЬНЕЕ автоматического согласия; доставка уточнения (fenced-шов):
//       недоказанное (WriteFailed) не помечается доставленным — видима очередь до
//       отправки, история не пишется; доказанное (Accepted) — ровно одна доставка;
//  c3 — ControlRace: ответ, «Стоп» и терминал хода сталкиваются на барьере — решение
//       по карточке не более ОДНОГО (ClaimInteractionAnswer под PendingLock), терминал
//       один; ответ после смены процесса, терминала или «Стопа» отклоняется. Идентичность
//       карточки привязана к ЖИВОМУ процессу (SessionEntry.ProcessRunId, D-H2E по вердикту
//       C-H2E): отказ реплики и голосовой ход двигают общий RunId без смены процесса —
//       ответ на их живую карточку принимается;
//  c1-изоляция (D-H2E): нога «изоляция» проверяет ТИП среды (IIsolatedProcessLauncher —
//       контейнерная песочница), а не non-nullness лаунчера: пилоту не-изолированного
//       владельца (хост-раннер) отказ ДО запуска; пилотный чат с worktree запускается —
//       якорь корня области один на записи (MakeHarnessBinding) и сверке (Compose).
public sealed class HarnessFenceTests : SessionManagerTestBase
{
    private const string SteerText = "уточнение в идущий ход";

    // Копия FlagGate из HarnessIdentityTests: флаг alternate-harnesses вкл/выкл.
    private sealed class FlagGate(bool on) : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) =>
            on && key == FeatureFlagKeys.AlternateHarnesses;
    }

    private SessionEntry EntryOf(string sessionId) => (SessionEntry)GetEntry(sessionId);

    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    // Стор и фабрика контекста — внутренние поля хоста (white-box, как у соседних наборов).
    private SessionStore StoreOf(TurnProcessHost host) =>
        (SessionStore)host.GetType()
            .GetField("_store", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(host)!;

    private TurnLaunchContextFactory FactoryOf(TurnProcessHost host) =>
        (TurnLaunchContextFactory)host.GetType()
            .GetField("_factory", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(host)!;

    // ─── Хелперы привязки, области и политики ─────────────────────────────────────────────

    private static SessionHarnessBinding MkBinding(string key,
        string? ownerId = null, string? projectId = null, string? rootPath = null,
        string? personaId = null) => new()
    {
        HarnessKey = key,
        OwnerId = ownerId,
        ProjectId = projectId,
        RootPath = rootPath,
        PersonaId = personaId,
        Attempt = 0,
        Version = 1,
        BoundAtUtc = DateTime.UtcNow,
    };

    private static HarnessLaunchScope Scope(string? owner = "user-1", string? project = null,
        string? root = null, string? persona = null) => new(owner, project, root, persona);

    private static LlmCapabilities Policy(bool supportsPlan) =>
        new("test", "Тест", supportsPlan, true, true, true, true, true, true);

    private static JsonElement InputJson(object value) => JsonSerializer.SerializeToElement(value);

    private static int UserMessagesInHistory(SessionEntry entry) =>
        GetAccumulator(entry).GetAll().OfType<StoredUserMessage>().Count();

    // ─── c1. Допуск запуска: политика (юнит-уровень, RefuseLaunch) ────────────────────────

    // Эталон не покрывается гейтом НИ при каких условиях: путь Claude не изменён и не
    // ослаблен — привязки нет, ключ claude-code, даже флаг выключен и изоляции нет.
    [Fact]
    public void LaunchAdmission_Etalon_BypassesGateEntirely()
    {
        // Привязки нет — чат эталонный по умолчанию.
        HarnessLaunchPolicy.RefuseLaunch(
            null, Scope(root: "какой-то корень"), "user-1",
            flagGate: null, mode: ClaudeMode.Plan,
            isolationAvailable: false, childRoute: true).Should().BeNull();

        // Явный claude-code — тот же эталон: все враждебные условия его не касаются.
        HarnessLaunchPolicy.RefuseLaunch(
            MkBinding(HarnessContract.ClaudeCode, "user-1"), Scope(), "user-1",
            flagGate: null, mode: ClaudeMode.Plan,
            isolationAvailable: false, childRoute: true, policy: Policy(false)).Should().BeNull();
    }

    // Флаг alternate-harnesses выключен (гейт не подан или ответил false) — пилот
    // блокируется; включён — допущен. Умолчание — выключен.
    [Fact]
    public void LaunchAdmission_FlagOff_Refuses_PilotOnly()
    {
        var binding = MkBinding(HarnessContract.QwenCode, "user-1");

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            flagGate: null, ClaudeMode.Default, true, false)
            .Should().NotBeNull().And.Contain("alternate-harnesses");

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(false), ClaudeMode.Default, true, false)
            .Should().NotBeNull().And.Contain("alternate-harnesses");

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Default, true, false).Should().BeNull();
    }

    // Неизвестный ключ — fail-closed (вторая линия на случай привязки вне стора).
    [Fact]
    public void LaunchAdmission_UnknownKey_Refuses()
    {
        HarnessLaunchPolicy.RefuseLaunch(MkBinding("gpt-code", "user-1"), Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Default, true, false)
            .Should().NotBeNull().And.Contain("Неизвестный движок");
    }

    // Область доступа сменилась с момента привязки — запуск пилота заблокирован.
    // Ломается РОВНО один элемент области, остальные совпадают.
    public enum ScopeField { Owner, Project, Persona }

    [Theory]
    [InlineData(ScopeField.Owner)]
    [InlineData(ScopeField.Project)]
    [InlineData(ScopeField.Persona)]
    public void LaunchAdmission_ScopeChanged_Refuses(ScopeField field)
    {
        var binding = field switch
        {
            ScopeField.Owner => MkBinding(HarnessContract.QwenCode, "другой-владелец"),
            ScopeField.Project => MkBinding(HarnessContract.QwenCode, "user-1", projectId: "проект-бывший"),
            _ => MkBinding(HarnessContract.QwenCode, "user-1", personaId: "персона-бывшая"),
        };

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Default, true, false)
            .Should().NotBeNull().And.Contain("Область доступа");
    }

    // Корень сверяется в КАНОНИЧЕСКОЙ форме: перенос или подмена симлинком (другая
    // каноническая форма) — отказ; тот же корень — допуск.
    [Fact]
    public void LaunchAdmission_RootCanonicalMismatch_Refuses()
    {
        var dirA = Path.Combine(_tempDir, "root-a");
        var dirB = Path.Combine(_tempDir, "root-b");
        Directory.CreateDirectory(dirA);
        Directory.CreateDirectory(dirB);

        var binding = MkBinding(HarnessContract.QwenCode, "user-1", rootPath: SafePath.Canonical(dirA));

        // Каноническая форма не совпала (корень перенесён/подменён) — отказ.
        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(root: dirB), "user-1",
            new FlagGate(true), ClaudeMode.Default, true, false)
            .Should().NotBeNull().And.Contain("рабочий корень");

        // Тот же корень (в канонической форме привязки) — допуск.
        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(root: dirA), "user-1",
            new FlagGate(true), ClaudeMode.Default, true, false).Should().BeNull();
    }

    // Изоляция невозможна — пилот не запускается: запасного старта на хосте нет
    // (эталон при том же условии проходит — см. LaunchAdmission_Etalon).
    [Fact]
    public void LaunchAdmission_NoIsolation_Refuses()
    {
        HarnessLaunchPolicy.RefuseLaunch(MkBinding(HarnessContract.QwenCode, "user-1"), Scope(),
            "user-1", new FlagGate(true), ClaudeMode.Default,
            isolationAvailable: false, childRoute: false)
            .Should().NotBeNull().And.Contain("Изоляция запуска невозможна");
    }

    // Детский маршрут — первая волна пилотов работает только на эталоне.
    [Fact]
    public void LaunchAdmission_ChildRoute_Refuses()
    {
        HarnessLaunchPolicy.RefuseLaunch(MkBinding(HarnessContract.QwenCode, "user-1"), Scope(),
            "user-1", new FlagGate(true), ClaudeMode.Default, true, childRoute: true)
            .Should().NotBeNull().And.Contain("детском маршруте");
    }

    // Политика (нога H2C-пересечения): режим сессии Plan при политике без плана —
    // отказ; политика не подана или план поддерживает — допуск.
    [Fact]
    public void LaunchAdmission_PlanPolicy_RefusesOnlyWhenPolicyDenied()
    {
        var binding = MkBinding(HarnessContract.QwenCode, "user-1");

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Plan, true, false, Policy(false))
            .Should().NotBeNull().And.Contain("Политика отказала");

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Plan, true, false, Policy(true)).Should().BeNull();

        HarnessLaunchPolicy.RefuseLaunch(binding, Scope(), "user-1",
            new FlagGate(true), ClaudeMode.Plan, true, false, policy: null).Should().BeNull();
    }

    // Все условия допущены — RefuseLaunch не отказывает (положительный контроль:
    // без него «все отказы» значили бы «политика не работает»).
    [Fact]
    public void LaunchAdmission_AllConditionsMet_Admitted()
    {
        HarnessLaunchPolicy.RefuseLaunch(
            MkBinding(HarnessContract.QwenCode, "user-1", projectId: "проект"),
            Scope(project: "проект", root: "/какой-то/корень"), "user-1",
            new FlagGate(true), ClaudeMode.Auto, true, false, Policy(true)).Should().BeNull();
    }

    // ─── c1. Допуск запуска через Compose (wiring: ноль побочных эффектов) ────────────────

    // Фабрика адаптеров, которая видела бы Create — доказательство «ноль запусков».
    private static Mock<ILlmSessionAdapterFactory> CountingFactories()
    {
        var factories = new Mock<ILlmSessionAdapterFactory>();
        factories.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Returns(new Mock<ILlmSessionAdapter>().Object);
        return factories;
    }

    // Старт НОВОГО чата с пилотной привязкой при выключенном флаге: отказ ДО побочного
    // эффекта — адаптер не создан (ноль запусков), чат не остаётся в реестре (откат).
    [Fact]
    public async Task Wiring_StartNew_Pilot_FlagOff_ThrowsBeforeSideEffects()
    {
        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(false);
        var factories = CountingFactories();
        SetPrivateField(host, "_adapters", factories.Object);

        var session = new Session { OwnerId = TestUserId, Mode = ClaudeMode.Auto };
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId);

        var act = () => host.StartNewSessionAsync(session, _tempDir, null, null);

        await act.Should().ThrowAsync<HarnessNotAvailableException>()
            .WithMessage("*alternate-harnesses*");
        factories.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()),
            Times.Never, "отказ ДО создания адаптера — ноль запусков");
        _sut.GetById(session.Id).Should().BeNull("чат не остался в реестре — откат сработал");
    }

    // Смена персоны чата после привязки — область устарела: старт пилота блокируется
    // до побочного эффекта (та же точка Compose, другой элемент области).
    [Fact]
    public async Task Wiring_StartNew_Pilot_PersonaChanged_Throws()
    {
        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(true);
        var factories = CountingFactories();
        SetPrivateField(host, "_adapters", factories.Object);

        var session = new Session { OwnerId = TestUserId, Mode = ClaudeMode.Auto };
        // Привязка сделана при прежней персоне; у чата персоны уже нет.
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, personaId: "персона-прежняя");

        var act = () => host.StartNewSessionAsync(session, _tempDir, null, null);

        await act.Should().ThrowAsync<HarnessNotAvailableException>()
            .WithMessage("*персона*");
        factories.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
    }

    // РЕЮЗ процесса (entry.Process == null → EnsureProcessAsync → Compose): пилотная
    // привязка при выключенном флаге — отказ до создания адаптера; процесс не поднят.
    [Fact]
    public async Task Wiring_Reuse_Pilot_FlagOff_Throws_NoProcessCreated()
    {
        var (session, _) = await MkRunningTurnAsync("reuse-off");
        var entry = EntryOf(session.Id);
        // Область привязки совпадает (владелец, проект, персона); корень не связываем —
        // сверка корня покрыта юнит-тестом LaunchAdmission_RootCanonicalMismatch.
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, session.ProjectId);

        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(false);
        var factories = CountingFactories();
        SetPrivateField(host, "_adapters", factories.Object);
        SetProcess(entry, null!);

        var act = () => host.EnsureProcessAsync(session.Id, entry);

        await act.Should().ThrowAsync<HarnessNotAvailableException>()
            .WithMessage("*alternate-harnesses*");
        entry.Process.Should().BeNull("процесс не поднят — допуск отработал до побочного эффекта");
        factories.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
    }

    // Пилот ДОПУЩЕН (флаг вкл, область совпадает, изоляция есть): запуск состоялся и
    // ключ движка дошёл до контекста запуска (HarnessKey) — иначе адаптер собрал бы
    // эталонный промпт/путь пилотного чужим движком.
    [Fact]
    public async Task Wiring_Reuse_Pilot_Admitted_HarnessKeyReachesContext()
    {
        var (session, _) = await MkRunningTurnAsync("reuse-on");
        var entry = EntryOf(session.Id);
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, session.ProjectId);

        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(true);

        var process = new Mock<ILlmSessionAdapter>();
        process.SetupGet(p => p.Info).Returns(session);
        process.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        LlmSessionContext? captured = null;
        var factories = new Mock<ILlmSessionAdapterFactory>();
        factories.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Callback<Session, LlmSessionContext>((_, ctx) => captured = ctx)
            .Returns(process.Object);
        SetPrivateField(host, "_adapters", factories.Object);
        SetProcess(entry, null!);

        await host.EnsureProcessAsync(session.Id, entry);

        captured.Should().NotBeNull("контекст запуска собран");
        captured!.HarnessKey.Should().Be(HarnessContract.QwenCode, "ключ движка дошёл до контекста");
        entry.Process.Should().BeSameAs(process.Object);
        process.Verify(p => p.StartAsync(), Times.Once, "допущенный пилот стартует");
    }

    // Изоляция недоступна (среда не отдала лаунчер) — реюз пилота блокируется:
    // запасной старт на хосте пилоту запрещён.
    [Fact]
    public async Task Wiring_Reuse_Pilot_NoIsolation_Throws()
    {
        var (session, _) = await MkRunningTurnAsync("reuse-noiso");
        var entry = EntryOf(session.Id);
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, session.ProjectId);

        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(true);
        // Контракт фабрики — non-null (неизвестный владелец → local), но ветка
        // «изоляции нет» в допуске защищена и от нарушения контракта: мок отвечает null.
        var launchers = new Mock<ILauncherFactory>();
        launchers.Setup(l => l.ForProject(It.IsAny<Project>())).Returns((IProcessLauncher)null!);
        launchers.Setup(l => l.ForOwner(It.IsAny<string?>())).Returns((IProcessLauncher)null!);
        SetPrivateField(FactoryOf(host), "_launchers", launchers.Object);
        SetProcess(entry, null!);

        var act = () => host.EnsureProcessAsync(session.Id, entry);

        await act.Should().ThrowAsync<HarnessNotAvailableException>()
            .WithMessage("*Изоляция*");
        entry.Process.Should().BeNull("процесс не поднят");
    }

    // Пилот НЕ-изолированного владельца (D-H2E, вердикт C-H2E блокер 1): фабрика отвечает
    // ЛОКАЛЬНЫМ (хостовым) раннером — LocalProcessRunner не контейнерная песочница (маркер
    // IIsolatedProcessLauncher на нём не объявлен). Прежний сигнал `launcher is not null`
    // был всегда true (ForOwner/ForProject не возвращают null), и такой чат пускался бы на
    // хост — «запасного старта на хосте нет» не соблюдалось. Отказ — ДО побочного эффекта:
    // адаптер не создан (ноль запусков), чат откатан из реестра.
    [Fact]
    public async Task Wiring_StartNew_Pilot_LocalOwner_NoIsolation_RefusedBeforeLaunch()
    {
        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(true);
        var factories = CountingFactories();
        SetPrivateField(host, "_adapters", factories.Object);
        var launchers = new Mock<ILauncherFactory>();
        launchers.Setup(l => l.ForProject(It.IsAny<Project>())).Returns(LocalProcessRunner.Instance);
        launchers.Setup(l => l.ForOwner(It.IsAny<string?>())).Returns(LocalProcessRunner.Instance);
        SetPrivateField(FactoryOf(host), "_launchers", launchers.Object);

        var session = new Session { OwnerId = TestUserId, Mode = ClaudeMode.Auto };
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId);

        var act = () => host.StartNewSessionAsync(session, _tempDir, null, null);

        await act.Should().ThrowAsync<HarnessNotAvailableException>()
            .WithMessage("*Изоляция*");
        factories.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()),
            Times.Never, "отказ ДО побочного эффекта — ноль запусков");
        _sut.GetById(session.Id).Should().BeNull("чат не остался в реестре — откат сработал");
    }

    // Пилотный чат с привязанным worktree чата (D-H2E, вердикт C-H2E блокер 2): запуск
    // СОСТОЯТСЯ. Якорь корня области — корень проекта (та же формула, что пишет
    // MakeHarnessBinding при привязке), а рабочая папка хода (EffectiveRoot = WorktreePath
    // ?? root) — рабочая копия внутри проекта, якорем не является. Прежняя сверка scope
    // с EffectiveRoot отклоняла каждый запуск такого чата текстом «перенос или симлинк»
    // (это ни то, ни другое), а с привязкой worktree до первого хода чат не стартовал
    // вовсе — сценарий из постановки вердикта.
    [Fact]
    public async Task Wiring_Reuse_Pilot_WithWorktree_Admitted()
    {
        var (session, _) = await MkRunningTurnAsync("wt-pilot");
        var entry = EntryOf(session.Id);
        var project = _projectManager.GetById(session.ProjectId!)
            ?? throw new InvalidOperationException("Тестовый проект не найден");
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, session.ProjectId,
            rootPath: SafePath.Canonical(project.RootPath));
        // Подвязан worktree чата: эффективный корень хода — дерево, якорь привязки —
        // корень проекта (подвязка до первого хода, как у AttachWorktreeAsync исполнителя)
        var wtDir = Path.Combine(_tempDir, "wt-pilot-tree");
        Directory.CreateDirectory(wtDir);
        session.WorktreePath = wtDir;

        var host = ProcessHost;
        StoreOf(host).HarnessGate = new FlagGate(true);
        var process = new Mock<ILlmSessionAdapter>();
        process.SetupGet(p => p.Info).Returns(session);
        process.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        LlmSessionContext? captured = null;
        var factories = new Mock<ILlmSessionAdapterFactory>();
        factories.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Callback<Session, LlmSessionContext>((_, ctx) => captured = ctx)
            .Returns(process.Object);
        SetPrivateField(host, "_adapters", factories.Object);
        SetProcess(entry, null!);

        await host.EnsureProcessAsync(session.Id, entry);

        captured.Should().NotBeNull("контекст запуска собран — отказ «рабочий корень» не сработал");
        captured!.HarnessKey.Should().Be(HarnessContract.QwenCode, "ключ движка дошёл до контекста");
        entry.Process.Should().BeSameAs(process.Object);
        process.Verify(p => p.StartAsync(), Times.Once, "пилот с worktree запускается");
    }

    // Перевязка родного ID у пилота с worktree (D2-H2E, вердикт C-D-H2E BLOCKER):
    // TryBindHarness ПЕРЕЗАПИСЫВАЕТ запись привязки — якорь области на этой записи обязан
    // быть тот же КОРЕНЬ ПРОЕКТА, что у MakeHarnessBinding и у Compose (единая формула).
    // Прежняя формула EffectiveRoot (WorktreePath ?? root) перезаписывала binding.RootPath
    // worktree-корнем, и следующий запуск отклонялся «рабочий корень: перенос или
    // симлинк» — симптом блокера 2 возвращался после первой же перевязки.
    [Fact]
    public async Task Binding_RebindWithWorktree_RootPathIsProjectRoot_NextLaunchAdmitted()
    {
        var (session, _) = await MkRunningTurnAsync("rebind-wt");
        var entry = EntryOf(session.Id);
        var project = _projectManager.GetById(session.ProjectId!)
            ?? throw new InvalidOperationException("Тестовый проект не найден");
        // Привязка при создании (как MakeHarnessBinding): якорь — корень проекта
        session.HarnessBinding = MkBinding(HarnessContract.QwenCode, TestUserId, session.ProjectId,
            rootPath: SafePath.Canonical(project.RootPath));
        // Подвязан worktree чата: рабочая папка хода съезжает, область — нет
        var wtDir = Path.Combine(_tempDir, "rebind-wt-tree");
        Directory.CreateDirectory(wtDir);
        session.WorktreePath = wtDir;

        var host = ProcessHost;
        var store = StoreOf(host);
        store.HarnessGate = new FlagGate(true);

        // Перевязка родного ID первым ходом (снимок создания: attempt=0, версия=1)
        store.TryBindHarness(session.Id, HarnessContract.QwenCode, "native-AAA",
            attempt: 1, expectedVersion: 1).Should().BeTrue();
        session.HarnessBinding.RootPath.Should().Be(SafePath.Canonical(project.RootPath),
            "запись: якорь области — корень проекта, а не worktree");

        // Следующий запуск (реюз → Compose): проходит, ключ движка до контекста
        var process = new Mock<ILlmSessionAdapter>();
        process.SetupGet(p => p.Info).Returns(session);
        process.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
        LlmSessionContext? captured = null;
        var factories = new Mock<ILlmSessionAdapterFactory>();
        factories.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Callback<Session, LlmSessionContext>((_, ctx) => captured = ctx)
            .Returns(process.Object);
        SetPrivateField(host, "_adapters", factories.Object);
        SetProcess(entry, null!);

        await host.EnsureProcessAsync(session.Id, entry);

        captured.Should().NotBeNull("после перевязки запуск не отклоняется «рабочим корнем»");
        captured!.HarnessKey.Should().Be(HarnessContract.QwenCode);
        process.Verify(p => p.StartAsync(), Times.Once, "допущенный пилот стартует");
    }

    // ─── c2. Допуск действия: цепочка DecideToolPermission ────────────────────────────────

    // Отказ проекта (deny-правило) СИЛЬНЕЕ режима «Авто»: явный запрет не перебивается
    // авто-согласием режима.
    [Fact]
    public void ActionPermission_DenyRule_OverridesAutoMode()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "Bash",
            Input = InputJson(new { command = "echo hi" }),
            Rules = [new PermissionRule { Pattern = "Bash", Action = "deny" }],
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Deny);
    }

    // Запрет записи в вику СИЛЬНЕЕ «Разрешать всегда» этого чата: единственный писатель
    // вики — Хранитель.
    [Fact]
    public void ActionPermission_WikiDeny_OverridesAutoAllow()
    {
        var dataDir = Path.Combine(_tempDir, "data-wiki");
        Directory.CreateDirectory(Path.Combine(dataDir, "wiki"));

        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "Write",
            Input = InputJson(new { file_path = Path.Combine(dataDir, "wiki", "страница.md") }),
            DataDir = dataDir,
            RootPath = _tempDir,
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
            AutoAllowTools = ["Write"],
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Deny);
    }

    // Гард «координатор не пишет код сам» СИЛЬНЕЕ персоны в AcceptEdits (авто-согласие
    // персоны): shell-запись как файл — deny, даже если чат персонный и автономный.
    [Fact]
    public void ActionPermission_CoordinatorGuard_OverridesPersona()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "Bash",
            Input = InputJson(new { command = "echo hi > out.txt" }),
            CoordinatorNoCode = true,
            PersonaId = "персона-x",
            StoredMode = ClaudeMode.AcceptEdits,
            EffectiveMode = ClaudeMode.Default,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Deny);
    }

    // D-H3B BLOCKER 4 (вердикт C-H3B, связь с H5B): shell-инструмент пилота qwen-code
    // run_shell_command — в жёстких ветвях H2E. Гард координатора: запись через shell
    // пилота — deny, даже если чат персонный и автономный. До ремонта жёсткие ветви
    // знали только Bash/PowerShell/Edit/Write, и мост прав H5B пропустил бы записывающий
    // shell пилота мимо deny.
    [Fact]
    public void ActionPermission_RunShellCommand_CoordinatorWrites_Deny()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "run_shell_command",
            Input = InputJson(new { command = "cat > Program.cs << 'EOF'\nclass X {}\nEOF" }),
            CoordinatorNoCode = true,
            PersonaId = "персона-x",
            StoredMode = ClaudeMode.AcceptEdits,
            EffectiveMode = ClaudeMode.Default,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Deny);
    }

    // D-H3B BLOCKER 4: wiki-backstop через shell пилота — синтаксис записи И токен пути
    // под {data}/wiki: deny. Чтение вики через shell (без синтаксиса записи) — не deny:
    // гейт стоит на запись, не на доступ.
    [Fact]
    public void ActionPermission_RunShellCommand_WikiWrite_Deny()
    {
        var dataDir = Path.Combine(_tempDir, "data-wiki-shell");
        Directory.CreateDirectory(Path.Combine(dataDir, "wiki"));
        var wikiFile = Path.Combine(dataDir, "wiki", "страница.md");

        var write = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "run_shell_command",
            Input = InputJson(new { command = $"echo 'текст' > \"{wikiFile}\"" }),
            DataDir = dataDir,
            RootPath = _tempDir,
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
        });
        write.Should().Be(HarnessPermissionVerdictKind.Deny,
            "запись в вику через shell пилота — мимо серверного backstop'а не проходит");

        var read = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "run_shell_command",
            Input = InputJson(new { command = $"cat \"{wikiFile}\"" }),
            DataDir = dataDir,
            RootPath = _tempDir,
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
        });
        read.Should().NotBe(HarnessPermissionVerdictKind.Deny,
            "чтение вики через shell — не запись, жёсткий отказ не срабатывает");
    }

    // D3-H3B BLOCKER 2 (вердикт C-D-H3B): regex токена не содержал ':' и '$' — три ходовые
    // формы шли мимо wiki-backstop'а: «D:\data\wiki\note.md» (диск терялся, Canonical
    // подставлял текущий диск процесса), «$DATA/wiki/x.md» (переменная резолвилась под
    // RootPath), «~/data/wiki/x.md» (~ трактовался литералом). Токен — с диск-префиксом;
    // fail-closed: $VAR/~ неразрешимы на сервере, диск чужого хоста — тоже; при синтаксисе
    // записи — Deny. На Windows-ране диск — родной: токен квалифицирован, решает IsWikiPath
    // (DataDir задан так, чтобы путь попадал под wiki этого DataDir).
    [Fact]
    public void ActionPermission_RunShellCommand_WikiWriteUnresolvablePrefixForms_Deny()
    {
        var dataDir = OperatingSystem.IsWindows()
            ? @"D:\data"
            : Path.Combine(_tempDir, "data-wiki-forms");

        HarnessPermissionVerdictKind VerdictOf(string command) =>
            HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
            {
                ToolName = "run_shell_command",
                Input = InputJson(new { command }),
                DataDir = dataDir,
                RootPath = _tempDir,
                EffectiveMode = ClaudeMode.Auto,
                StoredMode = ClaudeMode.Auto,
            });

        VerdictOf("echo x > \"D:\\data\\wiki\\note.md\"")
            .Should().Be(HarnessPermissionVerdictKind.Deny,
                "форма с диском Windows: на не-родном ране префикс неразрешим — fail-closed");
        VerdictOf("echo x > \"$DATA/wiki/x.md\"")
            .Should().Be(HarnessPermissionVerdictKind.Deny,
                "$VAR не разрешим на сервере — токен может вести в вику");
        VerdictOf("echo x > \"~/data/wiki/x.md\"")
            .Should().Be(HarnessPermissionVerdictKind.Deny,
                "~ (домашний каталог) не разрешим на сервере — fail-closed");
    }

    // «Авто» + безопасный shell (не из стоп-списка) — allow без карточки.
    [Fact]
    public void ActionPermission_AutoSafeShell_Allows()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "Bash",
            Input = InputJson(new { command = "echo hi" }),
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Allow);
    }

    // «Авто» + необратимая команда — НЕ авто-разрешается: карточка (Ask).
    [Fact]
    public void ActionPermission_AutoIrreversibleShell_Ask()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "Bash",
            Input = InputJson(new { command = "rm -rf /tmp/x" }),
            EffectiveMode = ClaudeMode.Auto,
            StoredMode = ClaudeMode.Auto,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Ask);
    }

    // Неизвестный инструмент без единого авто-согласия — Ask (карточка пользователю).
    [Fact]
    public void ActionPermission_UnknownTool_Ask()
    {
        var verdict = HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "mcp__нет__такого",
            Input = InputJson(new { аргумент = 1 }),
            EffectiveMode = ClaudeMode.Default,
            StoredMode = ClaudeMode.Default,
        });

        verdict.Should().Be(HarnessPermissionVerdictKind.Ask);
    }

    // Исполнитель задачи получает авто-согласие, но deny-правило проекта сильнее:
    // автономность не отменяет явного запрета.
    [Fact]
    public void ActionPermission_TaskExecutor_AllowsButDenyRuleWins()
    {
        HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "mcp__нет__такого",
            Input = InputJson(new { аргумент = 1 }),
            TaskExecution = true,
            EffectiveMode = ClaudeMode.Default,
            StoredMode = ClaudeMode.Default,
        }).Should().Be(HarnessPermissionVerdictKind.Allow);

        HarnessLaunchPolicy.DecideToolPermission(new HarnessToolPermissionRequest
        {
            ToolName = "mcp__нет__такого",
            Input = InputJson(new { аргумент = 1 }),
            TaskExecution = true,
            Rules = [new PermissionRule { Pattern = "mcp__нет__такого", Action = "deny" }],
            EffectiveMode = ClaudeMode.Default,
            StoredMode = ClaudeMode.Default,
        }).Should().Be(HarnessPermissionVerdictKind.Deny);
    }

    // ─── c2. Доставка уточнения (fenced-шов): доказательство или видимая очередь ──────────

    // Чат в идущем ходе с fenced-адаптером: TrySteerAsync(3 аргумента) отвечает заданным
    // исходом. As<> обязан идти до первого обращения к Object (Moq добавляет интерфейс
    // только до инициализации прокси) — поэтому здесь свежий Mock, не StubAdapter.
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter,
        Mock<ITurnFencedSteeringAdapter> Fenced)> MkFencedChatAsync(string suffix,
        SteerOutcome outcome = SteerOutcome.Accepted)
    {
        var session = await MkBusySessionAsync(suffix, SessionStatus.Working);
        session.Name = "есть имя";
        var entry = EntryOf(session.Id);
        var adapter = new Mock<ILlmSessionAdapter>();
        adapter.SetupGet(a => a.Info).Returns(session);
        adapter.SetupGet(a => a.HasLiveTurn).Returns(true);
        adapter.SetupGet(a => a.OrchestrationActive).Returns(false);
        adapter.SetupGet(a => a.SubmittedTurnSeq).Returns(7L);
        adapter.Setup(a => a.SendMessageAsync(It.IsAny<string>(), It.IsAny<IReadOnlyList<string>>(),
            It.IsAny<int>(), It.IsAny<bool>())).Returns(Task.CompletedTask);
        var fenced = adapter.As<ITurnFencedSteeringAdapter>();
        fenced.Setup(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()))
            .ReturnsAsync(outcome);
        SetProcess(entry, adapter.Object);
        return (session, entry, adapter, fenced);
    }

    // Недоказанное (WriteFailed) НЕ помечается доставленным: видима очередь до отправки
    // (ровно одна Agent-запись), история не пишется, live-баллона нет, состояние приёма
    // не висит. Fence при этом зван ровно один раз — попытка была.
    [Fact]
    public async Task Delivery_FencedWriteFailed_VisibleQueueNoDeliveryProof()
    {
        var (session, entry, _, fenced) = await MkFencedChatAsync("fence-fail", SteerOutcome.WriteFailed);
        var historyBefore = UserMessagesInHistory(entry);

        var result = await _sut.SendMessageAndWaitAsync(session.Id, SteerText, TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Steer, senderUserId: TestUserId, allowFencedSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Queued>("недоставленное встаёт в видимую очередь");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Once, "попытка fenced-добавки была ровно одна");
        _sut.GetPending(session.Id).Should().ContainSingle().Which.Kind.Should().Be(PendingKind.Agent);
        UserMessagesInHistory(entry).Should().Be(historyBefore,
            "история — доказательство доставки; на недоказанном оно не пишется");
        Sent<UserMessageMessage>().Should().BeEmpty("live-баллона на пути очереди нет — не оба канала");
        entry.SteerIntakes.Should().BeEmpty("состояние приёма не зависло после отказа");
    }

    // Доказанное (Accepted) — ровно одна доставка: очередь пуста, история записана
    // (доказательство), live-баллон один, fence зван один раз.
    [Fact]
    public async Task Delivery_FencedAccepted_SingleProvenDelivery()
    {
        var (session, entry, _, fenced) = await MkFencedChatAsync("fence-ok");

        var result = await _sut.SendMessageAndWaitAsync(session.Id, SteerText, TimeSpan.Zero,
            agentDepth: 1, mode: DeliveryMode.Steer, senderUserId: TestUserId, allowFencedSteer: true);

        result.Should().BeOfType<SendAndWaitResult.Steered>("принятое уточнение не поднимает новый ход");
        fenced.Verify(a => a.TrySteerAsync(It.IsAny<string>(), It.IsAny<string>(), It.IsAny<long>()),
            Times.Once, "fenced-шов вызван ровно один раз");
        _sut.GetPending(session.Id).Should().BeEmpty("после принятия очереди нет");
        UserMessagesInHistory(entry).Should().Be(1, "доставка доказана записью истории");
        Sent<UserMessageMessage>().Should().ContainSingle("live-баллон принятого уточнения");
    }

    // ─── c3. ControlRace: ответ, «Стоп» и терминал на барьере ─────────────────────────────

    // Чат с идущим ходом и карточкой разрешения: карточка выдана прогоном TestRunId
    // (атомарно приёмкой в TurnCompletion: PendingInteraction + PendingInteractionRun).
    private async Task<(Session Session, SessionEntry Entry, Mock<ILlmSessionAdapter> Adapter)>
        MkCardAsync(string suffix)
    {
        var (session, adapter) = await MkRunningTurnAsync(suffix);
        var entry = EntryOf(session.Id);
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new PermissionRequestMessage("req-1", "Bash", new { command = "echo hi" }), TestRunId);
        return (session, entry, adapter);
    }

    // Гонка трёх сторон (ответ, «Стоп», терминал) на барьере: решение по карточке —
    // не более ОДНОГО (ClaimInteractionAnswer под PendingLock), терминал один,
    // слот закрыт победителем, чат не залип в Waiting.
    [Fact]
    public async Task ControlRace_AnswerStopTerminal_AtMostOneDecision()
    {
        var (session, entry, adapter) = await MkCardAsync("race");
        var acc = GetAccumulator(entry);

        var go = new ManualResetEventSlim(false);
        Task[] racers =
        [
            Task.Run(() => { go.Wait(); _sut.RespondPermission(session.Id, "req-1", "allow"); }),
            Task.Run(() => { go.Wait(); _sut.Interrupt(session.Id); }),
            Task.Run(async () => { go.Wait();
                await InvokeOnMessageAsync(session.Id, acc,
                    new ResultMessage("success", 10, 1, null, null), TestRunId); }),
        ];
        go.Set();
        await Task.WhenAll(racers);

        Sent<InteractionResolvedMessage>().Should().HaveCountLessThanOrEqualTo(1,
            "решение по requestId не более одного при любой очерёдности гонки");
        adapter.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()),
            Times.AtMost(1), "процесс получил не более одного решения");
        entry.PendingInteraction.Should().BeNull("слот закрыл победивший заявщик");
        _sut.GetById(session.Id)!.Status.Should().NotBe(SessionStatus.Waiting,
            "чат вышел из Waiting при любой очерёдности");
    }

    // Ответ после СМЕНЫ процесса: карточка выдана прогоном 1, процесс сменился на прогон 2 —
    // поздний кадр прежнего прогона карточку НЕ разрешает (сверка попытки в claim).
    [Fact]
    public async Task ControlRace_AnswerAfterProcessSwap_Refused()
    {
        var (session, entry, first) = await MkCardAsync("swap");
        var second = StubAdapter(entry);
        SetProcess(entry, second.Object, runId: 2);

        _sut.RespondPermission(session.Id, "req-1", "allow");

        first.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()), Times.Never);
        second.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()), Times.Never,
            "карточка прежнего прогона не разрешается процессом нового");
        Sent<InteractionResolvedMessage>().Should().BeEmpty();
        // Отказ слот НЕ потребляет: карточка принадлежит прежнему прогону и сняется
        // его терминалом/«Стопом», а не чужим ответом.
        entry.PendingInteraction.Should().NotBeNull();
        _sut.GetById(session.Id)!.Status.Should().Be(SessionStatus.Waiting);
    }

    // Ответ на ЖИВУЮ карточку после отказа реплики (D-H2E, вердикт C-H2E блокер 3): отказ
    // (RefuseTurnAsync — сфера/детский/маршрут) двигает entry.RunId БЕЗ смены процесса, и
    // claim сверял бы карточку с общим RunId — ответ отклонялся бы «карточка выдана прежним
    // прогоном», а ЖИВОЙ процесс (доживающий фоновый агент) висел бы до часового таймаута.
    // Идентичность карточки привязана к процессу (ProcessRunId): процесс не менялся —
    // ответ принимается и доходит до процесса.
    [Fact]
    public async Task ControlRace_AnswerAfterTurnRefusal_StillAccepted_SameProcess()
    {
        var session = await MkBusySessionAsync("refusal-answer", SessionStatus.Active);
        session.Name = "есть имя"; // иначе фоновый уточнятор заголовка полезет в локальную модель
        session.ChildSpace = ChildSpaces.Lessons;
        var entry = EntryOf(session.Id);
        var adapter = StubAdapter(entry);
        SetProcess(entry, adapter.Object);

        // 1) Настоящий отказ реплики: чужая реплика в детский чат (RefuseTurnAsync:
        //    entry.RunId новый, entry.Process не трогается). Счётчик прогонов предварён —
        //    id отказа гарантированно отличается от TestRunId (счётчик глобальный на процесс
        //    тестов, его значение тесту не подконтрольно).
        var stranger = _userStore.Add("refusal-answer-stranger", "refusal-answer-pw-123456", "user");
        TurnProcessHost.NextRunId();
        var outcome = await _sut.SendMessageAsync(session.Id, "чужая реплика", [],
            senderUserId: stranger.Id);
        outcome.Should().Be(SendUserOutcome.Refused);
        await _sut.DrainPipelineAsync(session.Id).WaitAsync(TimeSpan.FromSeconds(10));
        entry.RunId.Should().NotBe(TestRunId, "отказ сдвинул id прогона без смены процесса");
        entry.ProcessRunId.Should().Be(TestRunId, "идентичность живого процесса не тронута");

        // 2) Доживающий процесс поднимает карточку — от своего прогона (TestRunId)
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new PermissionRequestMessage("req-1", "Bash", new { command = "echo hi" }), TestRunId);

        // 3) Ответ человека на ЖИВУЮ карточку принимается: процесс тот же
        _sut.RespondPermission(session.Id, "req-1", "allow");

        adapter.Verify(a => a.RespondPermission("req-1", "allow"), Times.Once,
            "живая карточка не отклоняется из-за сдвинутого отказом id прогона");
        entry.PendingInteraction.Should().BeNull("ответ заявил слот");
    }

    // Ответ на ЖИВУЮ карточку после локального голосового хода (D-H2E, вердикт C-H2E
    // блокер 3): голосовой ход (RunLocalVoiceTurnAsync — прямой вызов локали мимо CLI)
    // тоже двигает entry.RunId без смены процесса. Карточка от прогона живого CLI-процесса
    // остаётся ответной: claim сверяется с идентичностью процесса, а не с общим RunId.
    [Fact]
    public async Task ControlRace_AnswerAfterLocalVoiceTurn_StillAccepted_SameProcess()
    {
        var (session, entry, adapter) = await MkCardAsync("voice-answer");

        // Настоящий голосовой ход с висящим Ollama: RunId присваивается первыми строками
        // RunLocalVoiceTurnAsync, процесс не трогается, сам ход висит — карточка в это
        // время живая. Роль собирается так же, как в TurnIntakeSteeringTests.InstallLocalVoiceGate.
        var intake = OwnerOf("SteeringAdapterFor");
        var store = intake.GetType().GetField("_store", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(intake);
        var completion = intake.GetType().GetField("_completion", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(intake);
        var ollama = new Mock<ILocalLlmClient>();
        ollama.SetupGet(o => o.Enabled).Returns(true);
        var hanging = new TaskCompletionSource<ChatTurnResult>();
        ollama.Setup(o => o.ChatTurnAsync(It.IsAny<IReadOnlyList<ChatMsg>>(), It.IsAny<string?>(),
            It.IsAny<TimeSpan>(), It.IsAny<int>(), It.IsAny<int>(), It.IsAny<string?>(),
            It.IsAny<Func<string, Task>?>(), It.IsAny<CancellationToken>()))
            .Returns(hanging.Task);
        var router = new LocalActionRouter(ollama.Object, _actionOverrides,
            new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Ollama:Actions:chat-voice"] = "true",
            }).Build(), NullLogger<LocalActionRouter>.Instance);
        var voice = new LocalVoiceTurn(router, ollama.Object, _personaManager,
            (SessionStore)store!, (TurnCompletion)completion!);
        TurnProcessHost.NextRunId(); // предварён счётчик: id голоса гарантированно ≠ TestRunId
        var turn = voice.RunLocalVoiceTurnAsync(session.Id, entry);
        await WaitForConditionAsync(() => entry.RunId != TestRunId, TimeSpan.FromSeconds(5));
        entry.ProcessRunId.Should().Be(TestRunId, "голосовой ход процесс не менял");

        // Ответ человека на карточку от прогона ЖИВОГО процесса принимается
        _sut.RespondPermission(session.Id, "req-1", "allow");
        adapter.Verify(a => a.RespondPermission("req-1", "allow"), Times.Once,
            "голосовой ход сдвинул id прогона — живая карточка не отклоняется");
        entry.PendingInteraction.Should().BeNull("ответ заявил слот");

        // Ход завершается штатно — тест не оставляет висящий TCS
        hanging.SetResult(new ChatTurnResult("ок", null));
        await turn;
    }

    // Два одновременных ответа (двойной клик) — ровно ОДИНО решение: один вердикт
    // процессу, одна рассылка.
    [Fact]
    public async Task ControlRace_TwoConcurrentAnswers_SingleDecision()
    {
        var (session, entry, adapter) = await MkCardAsync("double");

        var go = new ManualResetEventSlim(false);
        Task[] answers =
        [
            Task.Run(() => { go.Wait(); _sut.RespondPermission(session.Id, "req-1", "allow"); }),
            Task.Run(() => { go.Wait(); _sut.RespondPermission(session.Id, "req-1", "allow"); }),
        ];
        go.Set();
        await Task.WhenAll(answers);

        // Рассылка ответа — fire-and-forget: ждём её arrivals, чтобы счётчик был честным.
        await WaitForConditionAsync(() => Sent<InteractionResolvedMessage>().Count > 0,
            TimeSpan.FromSeconds(3));
        Sent<InteractionResolvedMessage>().Should().ContainSingle("вердикт разослан ровно один раз");
        adapter.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()),
            Times.Once, "процесс получил решение ровно один раз");
        entry.PendingInteraction.Should().BeNull("слот заявлен победителем гонки");
    }

    // Ответ после ТЕРМИНАЛА хода: слот снял терминал — ответ протухший, отклоняется
    // (ни решения процессу, ни рассылки, чат не возвращается в Working).
    [Fact]
    public async Task ControlRace_AnswerAfterTerminal_Refused()
    {
        var (session, entry, adapter) = await MkCardAsync("after-term");
        await InvokeOnMessageAsync(session.Id, GetAccumulator(entry),
            new ResultMessage("success", 10, 1, null, null), TestRunId);

        _sut.RespondPermission(session.Id, "req-1", "allow");

        adapter.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()), Times.Never);
        Sent<InteractionResolvedMessage>().Should().BeEmpty();
        entry.PendingInteraction.Should().BeNull("терминал снял карточку");
        _sut.GetById(session.Id)!.Status.Should().NotBe(SessionStatus.Waiting);
    }

    // Ответ после «СТОПА»: «Стоп» заявляет карточку под тем же PendingLock — ответ,
    // пришедший после «Стопа», отклоняется и не улетает в умирающий процесс.
    [Fact]
    public async Task ControlRace_AnswerAfterStop_Refused()
    {
        var (session, entry, adapter) = await MkCardAsync("after-stop");

        _sut.Interrupt(session.Id);
        _sut.RespondPermission(session.Id, "req-1", "allow");

        adapter.Verify(a => a.RespondPermission(It.IsAny<string>(), It.IsAny<string>()), Times.Never,
            "после «Стопа» решение не уходит процессу");
        Sent<InteractionResolvedMessage>().Should().BeEmpty();
        entry.PendingInteraction.Should().BeNull("«Стоп» снял карточку");
    }

    // ─── Текст хода: маркер автора и разбор команд — нейтральный источник ─────────────────

    // Маркер и слэш-разбор вынесены из Claude-вертикали (прямая зависимость TurnIntake
    // от Claude устранена): предикаты те же, формат маркера — константа-контракт, у
    // ClaudeSession она остаётся форвардером.
    [Fact]
    public void TurnText_MarkerAndSlashParsing_NeutralSource()
    {
        HarnessLaunchPolicy.IsSlashCommand("/compact").Should().BeTrue();
        HarnessLaunchPolicy.IsSlashCommand("   /skill прогнать").Should().BeTrue();
        HarnessLaunchPolicy.IsSlashCommand("обычная реплика").Should().BeFalse();

        HarnessLaunchPolicy.ShouldMarkHumanText("текст", auto: false, systemDirective: false,
            senderPersonaId: null).Should().BeTrue();
        HarnessLaunchPolicy.ShouldMarkHumanText("текст", auto: true, systemDirective: false,
            senderPersonaId: null).Should().BeFalse("автоматика — не поправка человека");
        HarnessLaunchPolicy.ShouldMarkHumanText("текст", auto: false, systemDirective: false,
            senderPersonaId: "персона-x").Should().BeFalse("реплика персоны — не поправка человека");
        HarnessLaunchPolicy.ShouldMarkHumanText("/compact", auto: false, systemDirective: false,
            senderPersonaId: null).Should().BeFalse("команда — не поправка");

        var marked = HarnessLaunchPolicy.WithHumanTextMarker("привет");
        marked.Should().StartWith("<!-- ccs:human-text chars=6 sha=").And.EndWith("\nпривет");
        // Формат маркера — контракт фронта и прокси: у ClaudeSession он остаётся тем же.
        ClaudeSession.HumanTextMarkerFormat.Should().Be(HarnessLaunchPolicy.HumanTextMarkerFormat);
    }
}