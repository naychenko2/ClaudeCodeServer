using System.Reflection;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using FluentAssertions;
using Moq;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// HarnessEntryTests — шаг H5B фичи «Сменные харнессы CCS» (задача 5683ef56): входы выбора
// движка, фактический маршрут и факты старта/результата. Инварианты, которые держат тесты:
//  c1 — EntryGate каждого входа: отсутствие ключа даёт Claude (прежний путь) во всех трёх
//       фабриках (личный/проектный/персональный); выключенный флаг, неподдерживаемый явный
//       выбор (неизвестный ключ) и чужой resume пилотом дают НОЛЬ неразрешённых запусков
//       (допуск до диска: нет ни сессии, ни привязки, ни вызова фабрики); изменение модели
//       (смена провайдера) не меняет движок. Детские, общие, групповые и автоматические пути
//       ключ не подают вовсе (сигнатуры CreateGroupChatAsync/детских фабрик без harnessKey;
//       детский маршрут дополнительно отклоняется FactoryRoute и RefuseLaunch — H2C/H2E);
//  RouteRace — отзыв флага МЕЖДУ созданием и запуском: повторный допуск запуска (Compose →
//       RefuseLaunch) блокирует переподключение до побочного эффекта (ноль новых запусков,
//       чат и история целы, новый чат не создаётся, автоповтора нет); поздний итог старой
//       попытки и конфликт версии привязку не меняют (учёт по попытке и запросу), отзыв флага
//       старую запись не трогает;
//  c3 — факты ДВИЖКА старта/результата и паспорта совместимы по проводу: хвостовые optional
//       поля (HarnessKey/ContractVersion), старый wire-формат без них читается (null — «движок
//       не заявил», а не выдуманный дефолт), новый — с ними; расход хода пишется ОДНИМ
//       источником по ResultMessage (TurnCompletion → SpendMapping), второго журнала здесь нет.
// Хвосты карточки вне этого файла: живые трассы стенда — H5T, UI-выбор — H5F.
public sealed class HarnessEntryTests : SessionManagerTestBase
{
    // Копия FlagGate из HarnessIdentityTests/HarnessFenceTests: флаг alternate-harnesses вкл/выкл.
    private sealed class FlagGate(bool on) : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) =>
            on && key == FeatureFlagKeys.AlternateHarnesses;
    }

    private TurnProcessHost ProcessHost => (TurnProcessHost)OwnerOf("RestoreSteerCoreAsync");

    private SessionStore Store => StoreOf(ProcessHost);

    private SessionStore StoreOf(TurnProcessHost host) =>
        (SessionStore)host.GetType()
            .GetField("_store", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(host)!;

    // Личный чат (вне проекта) резолвит корень через UserStore.ResolveChatRoot — владелец
    // обязан быть зарегистрирован (как в SessionManagerCrudTests: _userStore.Add(...).Id).
    private string MkOwner(string tag) => _userStore.Add("h5b-" + tag, "password123", "user").Id;

    // Счётчик запусков: фабрика-заглушка вместо боевой, пишет каждый созданный адаптер.
    // «Ноль запусков» во всех тестах ниже = Verify(Create, Times.Never) или счётчик пуст.
    private Mock<ILlmSessionAdapterFactory> SwapCountingFactory(List<Session> created)
    {
        var factory = new Mock<ILlmSessionAdapterFactory>();
        factory.Setup(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()))
            .Returns((Session s, LlmSessionContext _) =>
            {
                created.Add(s);
                var adapter = new Mock<ILlmSessionAdapter>();
                adapter.SetupGet(p => p.Info).Returns(s);
                adapter.Setup(p => p.StartAsync()).Returns(Task.CompletedTask);
                return adapter.Object;
            });
        SetPrivateField(ProcessHost, "_adapters", factory.Object);
        return factory;
    }

    // ─── c1. Входы: ключ нет — прежний путь (во всех трёх фабриках) ────────────────────────

    [Fact]
    public async Task ВходБезКлюча_ТриФабрики_ЭталонныйДвижокБезПривязки()
    {
        var dir = MkProjectDir("nokey");
        var project = _projectManager.Create("NK", dir, TestUserId, TestUsername);
        var persona = MkPersona("Никто", null, project.Id);

        // Личный чат (POST /api/chats): ключ не прислан — привязки нет.
        var personal = await _sut.CreateChatAsync(MkOwner("nokey"), ClaudeMode.Auto);
        // Проектный чат (POST /api/projects/{pid}/sessions): явный эталонный ключ.
        var projectChat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto, harnessKey: HarnessContract.ClaudeCode);
        // Чат персоны (POST /api/personas/{id}/chats): пустая строка — тоже эталон.
        var personaChat = await _sut.CreatePersonaChatAsync(TestUserId, persona.Id, ClaudeMode.Auto, harnessKey: "  ");

        personal.HarnessBinding.Should().BeNull();
        projectChat.HarnessBinding.Should().BeNull();
        personaChat.HarnessBinding.Should().BeNull();
        SessionStore.EffectiveHarnessKey(personal).Should().Be(HarnessContract.ClaudeCode,
            "отсутствие выбора = эталонный движок, прежний путь");
    }

    // ─── c1. Входы: выключенный флаг, неизвестный ключ, resume пилотом — ноль запусков ────

    [Fact]
    public async Task ВходСПилотнымКлючомПриВыключенномФлаге_ОтказДоДискаНольЗапусков()
    {
        Store.HarnessGate = new FlagGate(false);
        var created = new List<Session>();
        var factory = SwapCountingFactory(created);

        var act = () => _sut.CreateChatAsync(TestUserId, ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*alternate-harnesses*");
        created.Should().BeEmpty("допуск создания — ДО запуска: фабрика не звалась");
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
        Store.Sessions.Should().BeEmpty("без допуска нет сессии — ни в реестре");
    }

    [Fact]
    public async Task ВходСНеизвестнымКлючом_ОтказБезСессийИЗапусков()
    {
        Store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        var factory = SwapCountingFactory(created);

        var act = () => _sut.CreateChatAsync(TestUserId, ClaudeMode.Auto, harnessKey: "gpt-code");

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*Неизвестный движок*");
        created.Should().BeEmpty("неподдерживаемый явный выбор не подменяется молча Claude");
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
        Store.Sessions.Should().BeEmpty();
    }

    [Fact]
    public async Task ВходПилотомСResumeSessionId_ОтказВосстановления()
    {
        Store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        var factory = SwapCountingFactory(created);

        // resume — путь эталонного движка (транскрипт CLI): пилот его не принимает,
        // чужой или свой resume не должен становиться ClaudeSessionId пилотного чата.
        var act = () => _sut.CreateChatAsync(TestUserId, ClaudeMode.Auto,
            resumeSessionId: "3f487ee3-e49e-4dde-acae-0b213dc9aa7f", harnessKey: HarnessContract.QwenCode);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*resumeSessionId*");
        created.Should().BeEmpty();
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Never);
        Store.Sessions.Should().BeEmpty();
    }

    // ─── c2. Входы различают ось движка и ось модели ───────────────────────────────────────

    [Fact]
    public async Task ВходыРазличаютДвижокИМодель_ДвеНезависимыеОси()
    {
        Store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        SwapCountingFactory(created);

        // Личный чат: модель glm-5.2 + движок qwen-code — пара «модель × провайдер» резолвится
        // из модели, ключ движка её не читает (контракт HarnessContract: оси независимы).
        var owner = MkOwner("axes");
        var personal = await _sut.CreateChatAsync(owner, ClaudeMode.Auto,
            model: "glm-5.2", harnessKey: HarnessContract.QwenCode);
        personal.Model.Should().Be("glm-5.2");
        personal.Provider.Should().Be("glm");
        personal.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode);
        personal.HarnessBinding.OwnerId.Should().Be(owner);

        // Проектный чат: та же пара осей в другой фабрике.
        var dir = MkProjectDir("axes");
        var project = _projectManager.Create("AX", dir, TestUserId, TestUsername);
        var projectChat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto,
            model: "glm-5.2", harnessKey: HarnessContract.OpenCodeV2);
        projectChat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.OpenCodeV2);
        projectChat.HarnessBinding.ProjectId.Should().Be(project.Id);
        projectChat.HarnessBinding.RootPath.Should().NotBeNull(
            "у проектного чата корень области (каноническая форма корня проекта) пишется в привязку");
    }

    // ─── c1. Изменение движка при смене модели: движок не меняется, запуск — по допуску ───

    [Fact]
    public async Task СменаМоделиНеМеняетДвижок_ИПослеОтзываФлагаЗапускОтклонён()
    {
        Store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        SwapCountingFactory(created);
        var owner = MkOwner("switch");

        var chat = await _sut.CreateChatAsync(owner, ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);
        var bindingVersion = chat.HarnessBinding!.Version;

        // Смена модели (PUT /api/chats/{id} → UpdateAsync): провайдер переезжает на glm,
        // ось «модель × аккаунт» НЕ трогает движок — привязка цела (версия не растёт).
        await _sut.UpdateAsync(chat.Id, owner, null, "glm-5.2", null);

        chat.Provider.Should().Be("glm", "модель сменилась — провайдер выводится из модели");
        chat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode,
            "смена модели не меняет движок: ось независима");
        chat.HarnessBinding.Version.Should().Be(bindingVersion,
            "смена модели не перевязывает движок");

        // Отзыв флага после смены модели: повторный допуск запуска блокирует — ноль
        // неразрешённых запусков, чат и привязка целы.
        Store.HarnessGate = new FlagGate(false);
        var entry = (SessionEntry)GetEntry(chat.Id);
        SetProcess(entry, null!);
        var act = () => ProcessHost.EnsureProcessAsync(chat.Id, entry);
        await act.Should().ThrowAsync<HarnessNotAvailableException>().WithMessage("*alternate-harnesses*");
        created.Should().HaveCount(1, "ноль НОВЫХ запусков: фабрика звалась ровно один раз — при создании");
        chat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode, "отзыв флага историю не удаляет");
    }

    // ─── c1. Ветвление пилота — отказ до создания преемника ────────────────────────────────

    [Fact]
    public async Task ВетвлениеПилота_ОтказДоСозданияПреемника()
    {
        Store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        SwapCountingFactory(created);
        var owner = MkOwner("branch");
        var chat = await _sut.CreateChatAsync(owner, ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);

        var act = () => _sut.BranchAsync(chat.Id, owner, 0, "якорь", ChatBranchInclude.Turn);

        // Родное состояние пилота — не в формате Claude CLI: ветвление (резак транскрипта)
        // честно отклоняется, новый чат не рождения.
        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*ветвление*");
        Store.Sessions.Should().HaveCount(1, "чат-преемник не родился");
    }

    // ─── RouteRace: отзыв флага между созданием и запуском; поздний итог старой попытки ────

    [Fact]
    public async Task RouteRace_ОтзывФлагаМеждуСозданиемИЗапуском_НольЗапусковИсторияЦела()
    {
        var store = Store;
        store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        var factory = SwapCountingFactory(created);

        // Создание при включенном флаге: чат с привязкой, адаптер создан один раз.
        var chat = await _sut.CreateChatAsync(MkOwner("racerace"), ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);
        chat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode);
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Once);
        var sessionsBefore = store.Sessions.Count;

        // Отзыв флага МЕЖДУ созданием и запуском (процесс умер — рестарт/разрыв):
        // повторный допуск запуска (EnsureProcess → Compose → RefuseLaunch) отклоняет.
        store.HarnessGate = new FlagGate(false);
        var entry = (SessionEntry)GetEntry(chat.Id);
        SetProcess(entry, null!);

        var act = () => ProcessHost.EnsureProcessAsync(chat.Id, entry);

        await act.Should().ThrowAsync<HarnessNotAvailableException>().WithMessage("*alternate-harnesses*");
        factory.Verify(f => f.Create(It.IsAny<Session>(), It.IsAny<LlmSessionContext>()), Times.Once,
            "ноль НОВЫХ запусков после отзыва: адаптер не пересоздавался");
        store.Sessions.Count.Should().Be(sessionsBefore, "чат не удалён и не дублирован — история и реестр целы");
        store.GetById(chat.Id)!.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode,
            "отзыв флага сохраняет привязку и историю (автоповтора и нового чата нет)");
    }

    [Fact]
    public async Task RouteRace_ПозднийИтогСтаройПопытки_ИКонфликтВерсии_ЗаписьНеМеняется()
    {
        var store = Store;
        store.HarnessGate = new FlagGate(true);
        var created = new List<Session>();
        SwapCountingFactory(created);
        var chat = await _sut.CreateChatAsync(MkOwner("latebind"), ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);
        // Снимок создания: attempt=0, версия=1 (MakeHarnessBinding).
        chat.HarnessBinding!.Attempt.Should().Be(0);
        chat.HarnessBinding.Version.Should().Be(1);

        // Первый ход движка отдал родной ID: привязка attempt=1, версия=2.
        store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-1",
            attempt: 1, expectedVersion: 1).Should().BeTrue();
        chat.HarnessBinding.NativeSessionId.Should().Be("native-1");
        chat.HarnessBinding.Version.Should().Be(2);

        // Поздний кадр СТАРОЙ попытки (attempt ниже сохранённой): запись не меняется.
        store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-old",
            attempt: 0, expectedVersion: 2).Should().BeFalse();
        chat.HarnessBinding.NativeSessionId.Should().Be("native-1", "старый ответ не перезаписывает");

        // Конфликт версии (снимок-ответ ушёл вперёд параллельной перевязкой): отказ записи.
        store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-2",
            attempt: 2, expectedVersion: 1).Should().BeFalse();
        chat.HarnessBinding.Version.Should().Be(2);

        // Идемпотентный повтор ТОГО ЖЕ ответа: true, версия не растёт (сетевой ретрай).
        store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-1",
            attempt: 1, expectedVersion: 2).Should().BeTrue();
        chat.HarnessBinding.Version.Should().Be(2, "повтор не двигает версию");

        // Отзыв флага: новых привязок нет, существующая запись (история) цела.
        store.HarnessGate = new FlagGate(false);
        var act = () => store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-3",
            attempt: 3, expectedVersion: 2);
        act.Should().Throw<InvalidOperationException>().WithMessage("*alternate-harnesses*");
        chat.HarnessBinding.NativeSessionId.Should().Be("native-1");
        chat.HarnessBinding.Version.Should().Be(2);
    }

    // ─── c3. Факты ДВИЖКА старта/результата: совместимость по проводу ─────────────────────

    private static readonly JsonSerializerOptions WireJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    [Fact]
    public void СобытиеСтарта_ФактыДвижкаСовместимыПоПроводу()
    {
        // СТАРЫЙ wire-формат (эмиттер до H5B, поля не пишет): десериализуется, факты — null
        // («движок не заявил»), а не выдуманный дефолт.
        var legacy = """
            {"sessionId":"s1","type":"session_started","claudeSessionId":"csid","isResume":false,
             "model":"glm-5.2","mode":"acceptEdits","provider":"glm"}
            """;
        var old = JsonSerializer.Deserialize<SessionStartedMessage>(legacy, WireJson)!;
        old.HarnessKey.Should().BeNull();
        old.ContractVersion.Should().BeNull();

        // Новый формат: факты движка едут по проводу (camelCase, хвост — старый клиент игнорирует).
        var started = new SessionStartedMessage("csid", false, "glm-5.2", "acceptEdits",
            Provider: "glm", HarnessKey: HarnessContract.QwenCode, ContractVersion: HarnessContract.Version);
        var json = JsonSerializer.Serialize(started, WireJson);
        json.Should().Contain("\"harnessKey\":\"qwen-code\"");
        json.Should().Contain("\"contractVersion\":\"1\"");
        JsonSerializer.Deserialize<SessionStartedMessage>(json, WireJson)!.HarnessKey
            .Should().Be(HarnessContract.QwenCode);
    }

    [Fact]
    public void СобытиеРезультата_ФактыДвижкаСовместимыПоПроводу()
    {
        // Результат без фактов (старый эмиттер/синтетический) читается как прежде.
        var legacy = """
            {"sessionId":"s1","type":"result","subtype":"success","durationMs":10,"numTurns":1,
             "upstreamProvider":"glm","upstreamModel":"glm-5.2"}
            """;
        var old = JsonSerializer.Deserialize<ResultMessage>(legacy, WireJson)!;
        old.HarnessKey.Should().BeNull();
        old.ContractVersion.Should().BeNull();
        old.UpstreamProvider.Should().Be("glm", "фактический апстрим хода (SP1) — прежние поля на месте");

        var result = new ResultMessage("success", 10, 1, null, null,
            UpstreamProvider: "glm", UpstreamModel: "glm-5.2",
            HarnessKey: HarnessContract.OpenCodeV2, ContractVersion: HarnessContract.Version);
        var json = JsonSerializer.Serialize(result, WireJson);
        json.Should().Contain("\"harnessKey\":\"opencode-v2\"");
        // Расход хода — ОДИН источник по этому ResultMessage: usage пропущен движком —
        // null в записи, а не ноль (SpendMapping.RecordTurnSpend при Usage=null пропуск не дописывает).
        result.Usage.Should().BeNull("пропуск не заменяется нулём");
    }

    [Fact]
    public void ПаспортХода_ФактыДвижкаСовместимыПоПроводу()
    {
        // Старая запись журнала паспортов (до H5B): читается, факты — null.
        var legacy = """
            {"sessionId":"s1","startedAt":"2026-12-13T12:00:00Z","endedAt":"2026-12-13T12:00:05Z",
             "durationSeconds":5,"outcome":"success","attempts":1,"substitutions":0,"egressRetries":0,
             "chain":[],"contextTokens":0,"recordedAt":"2026-12-13T12:00:05Z"}
            """;
        var old = JsonSerializer.Deserialize<TurnRunPassport>(legacy, WireJson)!;
        old.HarnessKey.Should().BeNull("старая запись без фактов движка — не «эталон по умолчанию»");
        old.ContractVersion.Should().BeNull();

        var passport = new TurnRunPassport("s1", DateTime.UtcNow, DateTime.UtcNow, 5, "success",
            null, null, "glm-5.2", "glm", 1, 0, 0, [], null, null, 0, DateTime.UtcNow)
        {
            HarnessKey = HarnessContract.ClaudeCode,
            ContractVersion = HarnessContract.Version,
        };
        var json = JsonSerializer.Serialize(passport, WireJson);
        json.Should().Contain("\"harnessKey\":\"claude-code\"");
        json.Should().Contain("\"contractVersion\":\"1\"");
    }
}