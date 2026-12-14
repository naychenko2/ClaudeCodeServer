using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Composition;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace ClaudeHomeServer.Tests.Services;

// HarnessIdentityTests — шаг H2D фичи «Сменные харнессы CCS» (задача 45a7fa77).
// Проверяются три критерия приёмки карточки:
//   c1 — перезагрузка фикстур: запись без ключа движка остаётся claude-code (тот же
//        ClaudeSessionId, история, UpdatedAt); неизвестный непустой ключ — явная ошибка;
//        смена профиля и модели не меняет движок (ось «модель × аккаунт» независима);
//   c2 — NativeScope по каждому пути: чужой владелец, сдвинутый корень (в т.ч. подмена
//        симлинком), смена персоны, чужой/неизвестный родной ID и неподдерживаемая
//        операция не читают и не меняют родное состояние и не создают новый чат;
//        отзыв флага alternate-harnesses сохраняет историю и границу;
//   c3 — IdentityRace: сериализация привязки по чату (лок + attempt/version) даёт ровно
//        одну привязку из двух конкурирующих ответов с разными родными ID; повторная
//        загрузка сохраняет привязку.
// Имена файлов фикстур: sessions.json (стор чатов, путь = каталог DataPath),
// {dataDir}/sessions/{csid}/history.json (история CCS), транскрипт в профиле CLI
// {dataDir}/claude-profile/projects/{уплощённый cwd}/{csid}.jsonl.
public sealed class HarnessIdentityTests : IDisposable
{
    private const string Owner = "owner-1";
    private const string Csid = "3f487ee3-e49e-4dde-acae-0b213dc9aa7f";

    // Те же опции сериализации, что у стора: перечисления строками (Status), иначе
    // фикстура не загрузится (SessionStore.Load читает их JsonStringEnumConverter'ом).
    private static readonly JsonSerializerOptions FixtureJson =
        new() { Converters = { new JsonStringEnumConverter() } };

    private readonly string _tempDir;

    public HarnessIdentityTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "harness_identity_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose() => TestFs.DeleteDirectoryResilient(_tempDir);

    private string MkDataDir(string name)
    {
        var dir = Path.Combine(_tempDir, name);
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static SessionCoreTestHost BuildHost(string dataDir, bool withGlm = false)
    {
        // Умолчания SessionCoreTestHost.AddDefaults уже задают DataPath, AutoSaveSeconds,
        // DefaultProjectsPath и ClaudeUserProfileDir от dataDir. configure регистрируется
        // последним и выигрывает у умолчания — поэтому glm-провайдер (цель смены профиля)
        // подсказывается полной заменой конфига, а не точечной дописью.
        if (!withGlm) return SessionCoreTestHost.Build(dataDir);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dataDir, "projects.json"),
                ["Session:AutoSaveSeconds"] = "0",
                ["DefaultProjectsPath"] = Path.Combine(dataDir, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(dataDir, "claude-profile"),
                ["LlmProviders:glm:ApiKey"] = "glm-key",
                ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
                ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
            })
            .Build();
        return SessionCoreTestHost.Build(dataDir, s => s.AddSingleton<IConfiguration>(config));
    }

    // Шов флага: H5B проводит FeatureFlagService; в тесте стору передаётся простая
    // заглушка (SessionStore.HarnessGate, null = флаг выключен по умолчанию).
    private sealed class FlagGate(bool on) : IFeatureFlagGate
    {
        public bool IsEnabled(string userId, string key) =>
            on && key == FeatureFlagKeys.AlternateHarnesses;
    }

    private (Project Project, string Dir) MkProject(SessionCoreTestHost host, string name)
    {
        var dir = Path.Combine(_tempDir, "root-" + name);
        Directory.CreateDirectory(dir);
        var projects = host.Services.GetRequiredService<ProjectManager>();
        return (projects.Create(name, dir, Owner, "test-user"), dir);
    }

    private async Task<Session> CreatePilotChatAsync(SessionCoreTestHost host, Project project,
        string harnessKey = HarnessContract.QwenCode)
    {
        var store = host.Services.GetRequiredService<SessionStore>();
        store.HarnessGate = new FlagGate(on: true);
        var creation = host.Services.GetRequiredService<ChatCreation>();
        return await creation.CreateAsync(project.Id, ClaudeMode.Auto, harnessKey: harnessKey);
    }

    private void WriteSessionsFixture(string dataDir, params Session[] sessions) =>
        JsonFileStore.Save(Path.Combine(dataDir, "sessions.json"), sessions.ToList(), FixtureJson);

    private string WriteHistoryFixture(string dataDir, string csid)
    {
        var dir = Path.Combine(dataDir, "sessions", csid);
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, "history.json");
        File.WriteAllText(path, "[{\"role\":\"user\",\"content\":\"история до перезагрузки\"}]");
        return path;
    }

    // Чат «до фичи»: без привязки движка, с готовой родной историей claude-code.
    private static Session LegacySession(string id) => new()
    {
        Id = id,
        OwnerId = Owner,
        Status = SessionStatus.Finished,
        ClaudeSessionId = Csid,
        Model = "sonnet",
        Provider = "claude",
        Name = "Чат до фичи",
        UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
    };

    // Транскрипт в профиле CLI: {профиль}/projects/{уплощённый cwd}/{csid}.jsonl — тот путь,
    // который ищет TranscriptMigrator.DeleteEverywhere по корням профилей (GetAllConfigRoots
    // включает UserProfileDir).
    private static string SeedTranscript(string dataDir, string cwd, string csid)
    {
        var dir = Path.Combine(dataDir, "claude-profile", "projects", TranscriptMigrator.FlattenCwd(cwd));
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, csid + ".jsonl");
        File.WriteAllText(file, "{\"type\":\"user\"}\n");
        return file;
    }

    // ============================ c1: перезагрузка и неизменность движка ============================

    [Fact]
    public void Перезагрузка_БезКлюча_ДвижокЭталонный_ИсторияИВремяНеТронуты()
    {
        var dataDir = MkDataDir("reload-plain");
        var legacy = LegacySession("chat-legacy");
        WriteSessionsFixture(dataDir, legacy);
        var historyPath = WriteHistoryFixture(dataDir, Csid);
        var historyBefore = File.ReadAllBytes(historyPath);

        using var host = BuildHost(dataDir); // конструктор SessionManager → LoadSessions
        var store = host.Services.GetRequiredService<SessionStore>();

        var s = store.GetById("chat-legacy")!;
        s.HarnessBinding.Should().BeNull("ключа нет — привязка не создаётся");
        SessionStore.EffectiveHarnessKey(s).Should().Be(HarnessContract.ClaudeCode,
            "отсутствующий ключ старой записи = эталонный движок");
        s.ClaudeSessionId.Should().Be(Csid, "родной ID claude-code читается как записан");
        s.UpdatedAt.Should().Be(legacy.UpdatedAt, "перезагрузка не двигает время чата");
        File.ReadAllBytes(historyPath).Should().Equal(historyBefore,
            "история CCS при перезагрузке не переписывается");
    }

    [Fact]
    public void Перезагрузка_НеизвестныйНепустойКлюч_ЯвнаяОшибка()
    {
        var dataDir = MkDataDir("reload-unknown");
        var legacy = LegacySession("chat-garbage");
        legacy.HarnessBinding = new SessionHarnessBinding { HarnessKey = "gpt-code", Version = 1 };
        WriteSessionsFixture(dataDir, legacy);

        // Fail-closed: неизвестный ключ — явная ошибка загрузки, а не тихая подмена эталоном
        // (иначе чат «пережил» бы перезагрузку с чужим движком).
        var act = () => BuildHost(dataDir);
        act.Should().Throw<InvalidOperationException>()
            .WithMessage("*gpt-code*")
            .Which.Message.Should().Contain("chat-garbage", "имя чата обязательно в ошибке");
    }

    [Fact]
    public async Task СменаПрофиляИМодели_НеМеняетДвижок()
    {
        var dataDir = MkDataDir("migrate-engine");
        using var host = BuildHost(dataDir, withGlm: true);
        var (project, _) = MkProject(host, "m1");
        var chat = await CreatePilotChatAsync(host, project);
        chat.HarnessBinding!.Version.Should().Be(1);

        await host.Manager.MigrateProviderAsync(chat.Id, project.OwnerId!, "glm-5.2");

        chat.Provider.Should().Be("glm");
        chat.Model.Should().Be("glm-5.2");
        chat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode,
            "смена профиля и модели — ось «модель × аккаунт», она независима от движка");
        chat.HarnessBinding.Version.Should().Be(1, "смена профиля не перевязывает движок");
        chat.HarnessBinding.NativeSessionId.Should().BeNull();
    }

    // ============================ допуск создания и восстановления ============================

    [Fact]
    public async Task СозданиеСПилотнымКлючомПриВыключенномФлаге_ОтказДоДиска()
    {
        var dataDir = MkDataDir("admit-off");
        using var host = BuildHost(dataDir); // гейт не передан: флаг выключен по умолчанию
        var (project, _) = MkProject(host, "a1");
        var store = host.Services.GetRequiredService<SessionStore>();
        var creation = host.Services.GetRequiredService<ChatCreation>();

        var act = () => creation.CreateAsync(project.Id, ClaudeMode.Auto,
            harnessKey: HarnessContract.QwenCode);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*alternate-harnesses*");
        store.Sessions.Should().BeEmpty("допуск до диска: без допуска нет сессии");
        File.Exists(Path.Combine(dataDir, "sessions.json")).Should().BeFalse("и записи на диске нет");
    }

    [Fact]
    public async Task СозданиеСНеизвестнымКлючом_ОтказБезСессий()
    {
        var dataDir = MkDataDir("admit-unknown");
        using var host = BuildHost(dataDir);
        var (project, _) = MkProject(host, "a2");
        var store = host.Services.GetRequiredService<SessionStore>();
        store.HarnessGate = new FlagGate(on: true);
        var creation = host.Services.GetRequiredService<ChatCreation>();

        var act = () => creation.CreateAsync(project.Id, ClaudeMode.Auto, harnessKey: "gpt-code");

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*Неизвестный движок*");
        store.Sessions.Should().BeEmpty();
    }

    [Fact]
    public async Task СозданиеПилотомСResumeSessionId_ОтказВосстановления()
    {
        var dataDir = MkDataDir("admit-resume");
        using var host = BuildHost(dataDir);
        var (project, _) = MkProject(host, "a3");
        var store = host.Services.GetRequiredService<SessionStore>();
        store.HarnessGate = new FlagGate(on: true);
        var creation = host.Services.GetRequiredService<ChatCreation>();

        // Пилот не принимает resumeSessionId: родной ID claude-code не должен садиться
        // в ClaudeSessionId пилотного чата (без перезаписи — события идут в прежнюю историю).
        var act = () => creation.CreateAsync(project.Id, ClaudeMode.Auto,
            resumeSessionId: Csid, harnessKey: HarnessContract.QwenCode);

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*не восстанавливает чат по resumeSessionId*");
        store.Sessions.Should().BeEmpty();
    }

    [Fact]
    public async Task СозданиеПилотомСФлагомВключён_ПривязкаСОбластьюИсессияНеПерезаписана()
    {
        var dataDir = MkDataDir("admit-on");
        using var host = BuildHost(dataDir);
        var (project, dir) = MkProject(host, "a4");
        var chat = await CreatePilotChatAsync(host, project);

        var b = chat.HarnessBinding;
        b.Should().NotBeNull();
        b!.HarnessKey.Should().Be(HarnessContract.QwenCode);
        b.NativeSessionId.Should().BeNull("родной ID выдаёт движок в первом ходу — перевязка H2E/H3A");
        b.OwnerId.Should().Be(project.OwnerId);
        b.ProjectId.Should().Be(project.Id);
        b.RootPath.Should().Be(SafePath.Canonical(dir), "корень области — каноническая форма");
        b.PersonaId.Should().BeNull();
        b.Version.Should().Be(1);
        b.Attempt.Should().Be(0);
        chat.ClaudeSessionId.Should().BeNull(
            "ClaudeSessionId не перезаписывается — события идут в прежнюю историю CCS");
    }

    // ============================ c2: NativeScope по путям ============================

    [Fact]
    public async Task ВетвлениеПилотногоДвижка_ЧестныйОтказБезНовогоЧата()
    {
        var dataDir = MkDataDir("branch-pilot");
        using var host = BuildHost(dataDir);
        var (project, _) = MkProject(host, "b1");
        var chat = await CreatePilotChatAsync(host, project);
        var creation = host.Services.GetRequiredService<ChatCreation>();
        var store = host.Services.GetRequiredService<SessionStore>();
        var countBefore = store.Sessions.Count;

        // Ветвление — чтение родного состояния (поиск источника, копия истории): для пилота
        // отказ ожидаемое состояние, преемник не рождается, IO по родному состоянию нет.
        var act = () => creation.BranchAsync(chat.Id, project.OwnerId!, 0, "якорь", "turn");

        await act.Should().ThrowAsync<NativeScopeRefusedException>()
            .WithMessage("*не поддерживает операцию «ветвление»*");
        store.Sessions.Count.Should().Be(countBefore, "чат-преемник не создан");
    }

    [Fact]
    public void АрхивВозвратИУдалениеПилотногоЧата_РодноеСостояниеНеТронуто()
    {
        var dataDir = MkDataDir("archive-pilot");
        using var host = BuildHost(dataDir);
        var (project, dir) = MkProject(host, "b2");
        var route = host.Services.GetRequiredService<CliRoute>();
        var store = host.Services.GetRequiredService<SessionStore>();

        // «Опасное» смешение: привязка пилота + записанный ClaudeSessionId + транскрипт
        // на диске. Чат собран руками (без фабрики): путь зовётся напрямую.
        var info = new Session
        {
            Id = "chat-mixed",
            ProjectId = project.Id,
            Provider = "claude",
            Model = "sonnet",
            ClaudeSessionId = Csid,
            HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = HarnessContract.QwenCode,
                OwnerId = Owner,
                ProjectId = project.Id,
                RootPath = SafePath.Canonical(dir),
                Version = 1,
            },
        };
        store.Sessions[info.Id] = new SessionEntry { Info = info };

        var cwd = route.TryResolveCwd(info)!;
        var transcript = SeedTranscript(dataDir, cwd, Csid);

        // Все три пути best-effort: отказ границы тихо пропускается, родное состояние
        // не читается и не меняется.
        route.ArchiveTranscriptCopy(info);
        route.RestoreTranscriptCopy(info);
        route.DeleteTranscript(info, Csid);

        File.Exists(transcript).Should().BeTrue("транскрипт пилота не тронут");
        route.FindArchivedCopyPath(Csid).Should().BeNull("копия в архив не создавалась");

        // Контроль: эталонный чат (без привязки) в той же папке — путь прежний, удаление
        // родного состояния действительно работает. Без него «файл цел» доказывал бы лишь
        // отсутствие поиска, а не отказ границы.
        const string ctlCsid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        var ctl = new Session
        {
            Id = "chat-plain-ctl",
            ProjectId = project.Id,
            Provider = "claude",
            Model = "sonnet",
            ClaudeSessionId = ctlCsid,
        };
        store.Sessions[ctl.Id] = new SessionEntry { Info = ctl };
        var ctlTranscript = SeedTranscript(dataDir, cwd, ctlCsid);
        route.DeleteTranscript(ctl, ctlCsid);
        File.Exists(ctlTranscript).Should().BeFalse(
            "эталонный путь не изменился: значит отказ пилота — не «поиск ничего не нашёл»");
    }

    [Fact]
    public async Task СменаПрофиляПилота_СменаПерсоны_ОтказПоляНеИзменены()
    {
        var dataDir = MkDataDir("migrate-persona");
        using var host = BuildHost(dataDir, withGlm: true);
        var (project, _) = MkProject(host, "b3");
        var chat = await CreatePilotChatAsync(host, project);

        // Собеседника поменяли после привязки: родное состояние принадлежит области
        // прежней персоны.
        chat.PersonaId = "persona-x";

        var act = () => host.Manager.MigrateProviderAsync(chat.Id, project.OwnerId!, "glm-5.2");
        await act.Should().ThrowAsync<NativeScopeRefusedException>().WithMessage("*персона*");
        chat.Provider.Should().NotBe("glm", "отказ произошёл до смены полей");
    }

    // Пилот с worktree (D2-H2E, вердикт C-D-H2E BLOCKER): worktree — рабочая копия
    // внутри проекта, якорь области — корень ПРОЕКТА (единая формула с MakeHarnessBinding
    // и RefuseLaunch). Прежняя формула EffectiveRoot (WorktreePath ?? root) заставляла
    // EnsureNativeScope ложным «корень сменился» отвергать смену профиля у такого чата.
    [Fact]
    public async Task СменаПрофиляПилотаСWorktree_НеОтказываетсяЛожнымКорнем()
    {
        var dataDir = MkDataDir("migrate-worktree");
        using var host = BuildHost(dataDir, withGlm: true);
        var (project, _) = MkProject(host, "b6");
        var chat = await CreatePilotChatAsync(host, project);
        // Чату подвязан worktree: рабочая папка уехала, корень проекта — тот же
        var wtDir = Path.Combine(_tempDir, "wt-migrate-tree");
        Directory.CreateDirectory(wtDir);
        chat.WorktreePath = wtDir;

        await host.Manager.MigrateProviderAsync(chat.Id, project.OwnerId!, "glm-5.2");

        chat.Provider.Should().Be("glm");
        chat.Model.Should().Be("glm-5.2");
        chat.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode,
            "смена профиля — ось «модель × аккаунт», независима от движка");
    }

    [Fact]
    public async Task СменаПрофиля_ПереездКорня_Отказ()
    {
        var dataDir = MkDataDir("migrate-root");
        using var host = BuildHost(dataDir, withGlm: true);
        var (project, dir) = MkProject(host, "b4");
        var chat = await CreatePilotChatAsync(host, project);
        var projects = host.Services.GetRequiredService<ProjectManager>();

        var newDir = Path.Combine(_tempDir, "root-b4-new");
        Directory.CreateDirectory(newDir);
        projects.GetById(project.Id)!.RootPath = newDir; // корень переехал после привязки

        var act = () => host.Manager.MigrateProviderAsync(chat.Id, project.OwnerId!, "glm-5.2");
        await act.Should().ThrowAsync<NativeScopeRefusedException>().WithMessage("*корень*");
        chat.Provider.Should().NotBe("glm");
        Directory.Exists(dir).Should().BeTrue("старый корень не жертва проверки");
    }

    [Fact]
    public async Task СменаПрофиля_СимлинкВместоКорня_ОтказЖертваЦелаНеТронута()
    {
        Skip.If(OperatingSystem.IsWindows(),
            "создание симлинков на Windows требует режима разработчика — проверка живёт в CI на Linux");
        var dataDir = MkDataDir("migrate-symlink");
        using var host = BuildHost(dataDir, withGlm: true);
        var (project, dir) = MkProject(host, "b5");
        var chat = await CreatePilotChatAsync(host, project);

        // Корень подменён симлинком на чужую папку: каноническая форма сменилась.
        var victim = Path.Combine(_tempDir, "victim-b5");
        Directory.CreateDirectory(victim);
        var victimMarker = Path.Combine(victim, "chuzhoy-fail.txt");
        File.WriteAllText(victimMarker, "не трогать");
        Directory.Delete(dir, recursive: true);
        File.CreateSymbolicLink(dir, victim);

        var act = () => host.Manager.MigrateProviderAsync(chat.Id, project.OwnerId!, "glm-5.2");
        await act.Should().ThrowAsync<NativeScopeRefusedException>().WithMessage("*корень*");
        File.ReadAllText(victimMarker).Should().Be("не трогать",
            "симлинк не даёт тронуть родное состояние чужой папки");
        chat.Provider.Should().NotBe("glm");
    }

    [Fact]
    public async Task NativeScope_ПрямыеПроверки_ОтказыИЭталонНеЗатронут()
    {
        var dataDir = MkDataDir("guard-direct");
        using var host = BuildHost(dataDir);
        var (project, _) = MkProject(host, "d1");
        var chat = await CreatePilotChatAsync(host, project);
        var store = host.Services.GetRequiredService<SessionStore>();

        // Чистая область: смена профиля поддерживается, отказа нет
        var actOk = () => store.EnsureNativeScope(chat, NativeOperation.MigrateProfile);
        actOk.Should().NotThrow();

        // Чужой владелец вызова
        var actOwner = () => store.EnsureNativeScope(chat, NativeOperation.MigrateProfile, callerOwnerId: "drugoj");
        actOwner.Should().Throw<NativeScopeRefusedException>().WithMessage("*чужим владельцем*");
        // Неподдерживаемые операции пилота (родное состояние — не в формате Claude CLI)
        var actSearch = () => store.EnsureNativeScope(chat, NativeOperation.Search);
        actSearch.Should().Throw<NativeScopeRefusedException>().WithMessage("*не поддерживает операцию «поиск»*");
        var actDelete = () => store.EnsureNativeScope(chat, NativeOperation.Delete);
        actDelete.Should().Throw<NativeScopeRefusedException>().WithMessage("*удаление транскрипта*");
        // Чужой/неизвестный родной ID
        var actForeignId = () => store.EnsureNativeScope(chat, NativeOperation.MigrateProfile, nativeId: "chuzhoy-id");
        actForeignId.Should().Throw<NativeScopeRefusedException>().WithMessage("*чужой или неизвестный родной ID*");
        // Старый белый список ID Claude на родном ID операции
        var actUnsafeId = () => store.EnsureNativeScope(chat, NativeOperation.MigrateProfile, nativeId: "../../etc/passwd");
        actUnsafeId.Should().Throw<NativeScopeRefusedException>().WithMessage("*белый список*");

        // Эталонный движок (привязки нет): путь прежний, NativeScope не мешает
        var plain = new Session { Id = "chat-plain", OwnerId = Owner };
        var actPlain = () => store.EnsureNativeScope(plain, NativeOperation.Branch, Csid, Owner);
        actPlain.Should().NotThrow();
    }

    [Fact]
    public void ОтзывФлага_ИсторияИГраницаСохранены_НовыеПривязкиЗапрещены()
    {
        var dataDir = MkDataDir("flag-revoke");
        var legacy = LegacySession("chat-pilot-bound");
        legacy.HarnessBinding = new SessionHarnessBinding
        {
            HarnessKey = HarnessContract.QwenCode,
            NativeSessionId = "native-1",
            OwnerId = Owner,
            Attempt = 1,
            Version = 1,
            BoundAtUtc = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        WriteSessionsFixture(dataDir, legacy);
        var historyPath = WriteHistoryFixture(dataDir, Csid);
        var historyBefore = File.ReadAllBytes(historyPath);

        // Флаг выключен (гейт не передан): Load не падает — отзыв флага не удаляет историю.
        using var host = BuildHost(dataDir);
        var store = host.Services.GetRequiredService<SessionStore>();
        var s = store.GetById("chat-pilot-bound")!;
        s.HarnessBinding!.NativeSessionId.Should().Be("native-1");
        SessionStore.EffectiveHarnessKey(s).Should().Be(HarnessContract.QwenCode);
        File.ReadAllBytes(historyPath).Should().Equal(historyBefore, "история сохранена при отзыве флага");

        // Граница продолжает держать: операция пилота по-прежнему отсекается.
        var actGuard = () => store.EnsureNativeScope(s, NativeOperation.Search);
        actGuard.Should().Throw<NativeScopeRefusedException>();

        // Новая привязка при выключенном флаге — отказ, запись не изменилась.
        var act = () => store.TryBindHarness("chat-pilot-bound", HarnessContract.QwenCode, "native-2",
            attempt: 2, expectedVersion: 1);
        act.Should().Throw<InvalidOperationException>().WithMessage("*alternate-harnesses*");
        s.HarnessBinding!.Version.Should().Be(1);
        s.HarnessBinding.NativeSessionId.Should().Be("native-1");
    }

    // ============================ c3: IdentityRace — сериализация привязки ============================

    [Fact]
    public async Task IdentityRace_ДваРазныхID_РовноОднаПривязкаИпослеПерезагрузки()
    {
        var dataDir = MkDataDir("race");
        using var host1 = BuildHost(dataDir);
        var (project, _) = MkProject(host1, "race");
        var store = host1.Services.GetRequiredService<SessionStore>();
        store.HarnessGate = new FlagGate(on: true);
        var creation = host1.Services.GetRequiredService<ChatCreation>();
        var chat = await creation.CreateAsync(project.Id, ClaudeMode.Auto); // эталон: без привязки, без csid
        chat.ClaudeSessionId.Should().BeNull();

        // Первая привязка: qwen-code + native-AAA (снимок ответа: attempt=1, версия до записи = 0)
        var first = store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-AAA",
            attempt: 1, expectedVersion: 0);
        first.Should().BeTrue();
        chat.HarnessBinding!.Version.Should().Be(1);
        chat.HarnessBinding.Attempt.Should().Be(1);

        // Конкуренция: два ответа с РАЗНЫМИ родными ID и одинаковым снимком (attempt/version).
        // Барьер запускает их одновременно — порядок под локом не детерминирован, но победитель
        // ровно один (версия-CAS), проигравший запись не меняет.
        var start = new ManualResetEventSlim(false);
        Task<bool> Race(string nativeId) => Task.Run(() =>
        {
            start.Wait();
            return store.TryBindHarness(chat.Id, HarnessContract.QwenCode, nativeId,
                attempt: 2, expectedVersion: 1);
        });
        var taskA = Race("native-BBB");
        var taskB = Race("native-CCC");
        start.Set();
        var results = await Task.WhenAll(taskA, taskB);

        results.Count(r => r).Should().Be(1,
            "привязка сериализована по чату: лок + версия-CAS пропускают ровно один ответ");
        var winner = results[0] ? "native-BBB" : "native-CCC";
        var binding = chat.HarnessBinding!;
        binding.NativeSessionId.Should().Be(winner, "конфликт проигравшего запись не меняет");
        binding.Version.Should().Be(2);
        binding.Attempt.Should().Be(2);
        chat.ClaudeSessionId.Should().BeNull("привязка никогда не пишет ClaudeSessionId");

        // Старый ответ прежней попытки: attempt ниже сохранённой — отброшен, запись не тронута.
        var stale = store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "native-DDD",
            attempt: 1, expectedVersion: 2);
        stale.Should().BeFalse();
        chat.HarnessBinding!.NativeSessionId.Should().Be(winner);
        chat.HarnessBinding.Version.Should().Be(2);

        // Идемпотентный повтор того же ответа: версия от сетевого ретрая не растёт.
        var repeat = store.TryBindHarness(chat.Id, HarnessContract.QwenCode, winner,
            attempt: 2, expectedVersion: 2);
        repeat.Should().BeTrue();
        chat.HarnessBinding!.Version.Should().Be(2);

        // Смена движка у существующего чата — отказ (возврат — новый чат, не замена движка).
        var swap = () => store.TryBindHarness(chat.Id, HarnessContract.OpenCodeV2, "native-EEE",
            attempt: 3, expectedVersion: 2);
        swap.Should().Throw<InvalidOperationException>().WithMessage("*не меняется*");

        // Повторная загрузка: привязка пережила перезапуск (запись на диске — итог гонки).
        host1.Dispose();
        using var host2 = BuildHost(dataDir);
        var store2 = host2.Services.GetRequiredService<SessionStore>();
        var reloaded = store2.GetById(chat.Id)!;
        reloaded.HarnessBinding!.HarnessKey.Should().Be(HarnessContract.QwenCode);
        reloaded.HarnessBinding.NativeSessionId.Should().Be(winner);
        reloaded.HarnessBinding.Version.Should().Be(2);
        reloaded.HarnessBinding.Attempt.Should().Be(2);
    }

    [Fact]
    public async Task TryBindHarness_ПлохиеДанные_ОтказЗаписьНеИзменена()
    {
        var dataDir = MkDataDir("bind-bad");
        using var host = BuildHost(dataDir);
        var (project, _) = MkProject(host, "e1");
        var store = host.Services.GetRequiredService<SessionStore>();
        store.HarnessGate = new FlagGate(on: true);
        var chat = await host.Services.GetRequiredService<ChatCreation>()
            .CreateAsync(project.Id, ClaudeMode.Auto);

        // Родной ID участвует в построении путей — на нём старый белый список ID Claude.
        var actUnsafe = () => store.TryBindHarness(chat.Id, HarnessContract.QwenCode, "../../evil",
            attempt: 1, expectedVersion: 0);
        actUnsafe.Should().Throw<InvalidOperationException>().WithMessage("*белый список*");
        // Неизвестный ключ
        var actUnknown = () => store.TryBindHarness(chat.Id, "gpt-code", "native-1",
            attempt: 1, expectedVersion: 0);
        actUnknown.Should().Throw<InvalidOperationException>().WithMessage("*Неизвестный движок*");
        // Эталонный движок не привязывается: отсутствие привязки = claude-code.
        var actPlain = () => store.TryBindHarness(chat.Id, HarnessContract.ClaudeCode, "native-1",
            attempt: 1, expectedVersion: 0);
        actPlain.Should().Throw<InvalidOperationException>().WithMessage("*не привязывается*");
        // Неизвестный чат — false без исключения, допуск не спрашивается.
        store.TryBindHarness("chat-net-takogo", HarnessContract.QwenCode, "native-1", 1, 0)
            .Should().BeFalse();

        chat.HarnessBinding.Should().BeNull("все отказы — до записи");
    }

    // OC-2C-prep (задача 7add8596): четвёртый ключ харнесса принят в контракт — допуск
    // (SessionStore.AdmitHarness/TryBindHarness) и гейт запуска (HarnessLaunchPolicy.RefuseLaunch)
    // не отвергают opencode-claude-agent как неизвестный. Неизвестный ключ по-прежнему
    // отвергается (fail-closed), эталонные ключи и Version не тронуты.
    [Fact]
    public void HarnessContract_КлючOpencodeClaudeAgent_Известен_ЧужойОтвергается()
    {
        HarnessContract.OpenCodeClaudeAgent.Should().Be("opencode-claude-agent");
        HarnessContract.IsKnown(HarnessContract.OpenCodeClaudeAgent).Should().BeTrue();
        HarnessContract.IsKnown("opencode-claude-agent").Should().BeTrue();
        foreach (var known in new[]
                 { HarnessContract.ClaudeCode, HarnessContract.QwenCode,
                   HarnessContract.OpenCodeV2, HarnessContract.OpenCodeClaudeAgent })
            HarnessContract.IsKnown(known).Should().BeTrue();
        HarnessContract.IsKnown("gpt-code").Should().BeFalse("неизвестный ключ отвергается как прежде");
        HarnessContract.IsKnown(string.Empty).Should().BeFalse();
        HarnessContract.IsKnown(null).Should().BeFalse();
    }
}