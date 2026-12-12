using System.Reflection;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Sessions;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// Пути ЗАПИСИ проектного допуска провайдеров (фича «Запрещённые провайдеры в локальных
// проектах», шаг B3; единый предикат — LlmProviderAvailability.IsAllowedInProject из B1):
//   • WritePaths — создание чата и смена модели ЯВНОЙ запрещённой моделью отклоняются ДО
//     побочных эффектов (сессия не создаётся, поля чата не меняются; REST-слой отвечает 400 —
//     InvalidOperationException ловят контроллеры, MCP chats_create — error инструмента).
//     Явный выбор ловится и на ТОМ ЖЕ ключе (старый чат на запрещённой паре: повторный
//     выбор — тоже выбор цели), и на псевдониме (модель резолвится в провайдера по
//     префиксу). Неявное назначение (модель персоны, группа, дефолт места) здесь не
//     проверяется — его запуск прикрывает B2 (блоки (0)/(а1)/(б)/(в) адаптера);
//   • MigrationPaths — прямой запрос миграции на запрещённую цель отклонён ДО копирования
//     транскрипта (предикат B1 спрашивается в MigrateProviderAsync явно — хвост ревью B2,
//     канд.9); карточка «Продолжить на …» запрещённых вариантов не предлагает и без целей
//     не рассылается; переход С запрещённого ключа на разрешённый работает;
//   • WriteRace — две параллельные смены одной сессии: разрешённая и запрещённая; проверка
//     актуальной цели — в секции записи (MigrateGate), отказ без частичной записи.
// Локальность проекта — ProjectCapabilities.IsDeviceBound (CreateLocal ставит DeviceId).
// Старые чаты по флагу НЕ мигрируются: запрещённая пара в чате живёт, но переписать её
// явным выбором нельзя, переименование — доступно.
public sealed class ProjectAdmissionWritePathsTests : IDisposable
{
    private const string Owner = "test-user-id";

    private readonly string _tempDir;
    private readonly SessionCoreTestHost _host;
    private readonly SessionManager _sut;
    private readonly ProjectManager _projects;
    private readonly ClaudeSubscriptionPool _pool;
    private readonly SessionStore _store;
    private readonly LlmProviderRegistry _providers;
    private readonly TestSessionBroadcaster _broadcaster = new();

    public ProjectAdmissionWritePathsTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "ccs_admission_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(_tempDir, "projects.json"),
            ["Session:AutoSaveSeconds"] = "0",
            ["DefaultProjectsPath"] = Path.Combine(_tempDir, "homes"),
            ["ClaudeUserProfileDir"] = Path.Combine(_tempDir, "claude-profile"),
            // acme — запрещён в локальных проектах (B1-флаг)
            ["LlmProviders:acme:DisplayName"] = "Acme",
            ["LlmProviders:acme:ApiKey"] = "acme-key",
            ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
            ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
            ["LlmProviders:acme:Models:0:Id"] = "acme-model",
            // glm и kimi — без флага (контроль и разрешённые цели)
            ["LlmProviders:glm:ApiKey"] = "glm-key",
            ["LlmProviders:glm:AnthropicBaseUrl"] = "https://glm.example.com/anthropic",
            ["LlmProviders:glm:Models:0:Id"] = "glm-5.2",
            ["LlmProviders:kimi:ApiKey"] = "kimi-key",
            ["LlmProviders:kimi:AnthropicBaseUrl"] = "https://kimi.example.com/anthropic",
            ["LlmProviders:kimi:Models:0:Id"] = "kimi-model",
            // пул подписок
            ["ClaudeSubscriptions:acc-a:OAuthToken"] = "token-acc-a",
        }).Build();

        _host = SessionCoreTestHost.Build(_tempDir, s =>
        {
            s.AddSingleton<IConfiguration>(config);
            s.AddSingleton<ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(_broadcaster);
            // Единый предикат B1: боевая регистрация — в слое Llm (LlmSubsystem), тестовый
            // контейнер его не поднимает; собираем из тех же зависимостей, что и прод
            s.AddSingleton(sp => new LlmProviderAvailability(
                sp.GetRequiredService<LlmProviderRegistry>(),
                sp.GetRequiredService<ClaudeSubscriptionPool>(),
                sp.GetRequiredService<IConfiguration>()));
        });
        _sut = _host.Manager;
        _projects = _host.Services.GetRequiredService<ProjectManager>();
        _pool = _host.Services.GetRequiredService<ClaudeSubscriptionPool>();
        _store = _host.Services.GetRequiredService<SessionStore>();
        _providers = _host.Services.GetRequiredService<LlmProviderRegistry>();
    }

    public void Dispose()
    {
        _host.Dispose();
        Helpers.TestFs.DeleteDirectoryResilient(_tempDir);
    }

    private Project MkLocalProject(string suffix) =>
        _projects.CreateLocal("LOC-" + suffix, "/home/dev/proj-" + suffix, Owner, "dev-1");

    private Project MkServerProject(string suffix)
    {
        var dir = Path.Combine(_tempDir, "srv_" + suffix);
        Directory.CreateDirectory(dir);
        return _projects.Create("SRV-" + suffix, dir, Owner, "test-user");
    }

    // Старый чат (до флага): запрещённая пара записана в поля в обход проверок — по флагу
    // старые чаты НЕ мигрируются, чат живёт с парой, но явный выбор на неё закрыт
    private async Task<Session> MkLegacyForbiddenChatAsync(Project project, string suffix)
    {
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto, name: "старый-" + suffix);
        chat.Model = "acme-model";
        chat.Provider = "acme";
        return chat;
    }

    // ── WritePaths (c1) ────────────────────────────────────────────────────────────────

    [Fact]
    public async Task WritePaths_СозданиеСЯвнойЗапрещённойМоделью_ОтказБезНовойСессии()
    {
        var project = MkLocalProject("w1");
        var before = _store.Sessions.Count;

        var act = async () => await _sut.CreateAsync(project.Id, ClaudeMode.Auto, model: "acme-model");

        await act.Should().ThrowAsync<InvalidOperationException>()
            .WithMessage("*запрещён*");
        // 0 новых сессий: отказ ДО регистрации чата и до старта процесса
        _store.Sessions.Count.Should().Be(before);
    }

    [Fact]
    public async Task WritePaths_СозданиеСЯвнымЗапрещённымПоставщиком_Отказ()
    {
        var project = MkLocalProject("w2");
        var before = _store.Sessions.Count;

        var act = async () => await _sut.CreateAsync(project.Id, ClaudeMode.Auto,
            model: "glm-5.2", providerKey: "acme");

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*запрещён*");
        _store.Sessions.Count.Should().Be(before);
    }

    [Fact]
    public async Task WritePaths_СерверныйПроектФлагНеДействует_СозданиеРазрешено()
    {
        var project = MkServerProject("w3");

        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto, model: "acme-model");

        chat.Model.Should().Be("acme-model", "в серверном проекте флаг не действует (ADR-016)");
    }

    [Fact]
    public async Task WritePaths_СменаМоделиНаЗапрещённую_ОтказБезЧастичнойЗаписи()
    {
        var project = MkLocalProject("w4");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        var (modelBefore, providerBefore) = (chat.Model, chat.Provider);

        var act = async () => await _sut.UpdateAsync(chat.Id, Owner, name: "новое имя",
            model: "acme-model", effort: null);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*запрещён*");
        // Отказ ДО записи: ни модель, ни имя (смешанный запрос) не применены
        chat.Model.Should().Be(modelBefore);
        chat.Provider.Should().Be(providerBefore);
        chat.Name.Should().NotBe("новое имя");
    }

    [Fact]
    public async Task WritePaths_ПовторныйВыборТогоЖеКлюча_Отказ()
    {
        var project = MkLocalProject("w5");
        var chat = await MkLegacyForbiddenChatAsync(project, "w5");

        // Та же пара, что у чата: повторный выбор запрещённой цели — тоже отказ,
        // а не «нечего менять» (ProviderUnchangedException здесь не при чём)
        var act = async () => await _sut.UpdateAsync(chat.Id, Owner, name: null,
            model: "acme-model", effort: null);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*запрещён*");
        chat.Model.Should().Be("acme-model");
        chat.Provider.Should().Be("acme");
    }

    [Fact]
    public async Task WritePaths_ПсевдонимЗапрещённогоПровайдера_Отказ()
    {
        var project = MkLocalProject("w6");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);

        // Модель не из каталога, но резолвится в провайдера по префиксу ключа
        // (LlmProviderRegistry.ResolveByModel, EffectiveModelPrefixes = ключ)
        var act = async () => await _sut.UpdateAsync(chat.Id, Owner, name: null,
            model: "acme-preview", effort: null);

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*запрещён*");
    }

    [Fact]
    public async Task WritePaths_ПереименованиеСтарогоЗапрещённогоЧата_Доступно()
    {
        var project = MkLocalProject("w7");
        var chat = await MkLegacyForbiddenChatAsync(project, "w7");

        var updated = await _sut.UpdateAsync(chat.Id, Owner, name: "переименован",
            model: null, effort: null);

        updated!.Name.Should().Be("переименован",
            "старый чат на запрещённой паре живёт: по флагу не мигрируем, имя переименовываем");
        chat.Provider.Should().Be("acme");
    }

    // ── MigrationPaths (c2) ────────────────────────────────────────────────────────────

    [Fact]
    public async Task MigrationPaths_МиграцияНаЗапрещённуюЦель_ОтказДоКопированияТранскрипта()
    {
        var project = MkLocalProject("m1");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        chat.Model = "glm-5.2";
        chat.Provider = "glm";
        var csid = "csid-admission-1";
        chat.ClaudeSessionId = csid;
        // Транскрипт в профиле источника (glm): при миграции он скопировался бы в профиль acme
        var srcDir = Directory.CreateDirectory(Path.Combine(_providers.GetProfileDir("glm"),
            "projects", "flat-cwd")).FullName;
        await File.WriteAllTextAsync(Path.Combine(srcDir, csid + ".jsonl"), "{\"type\":\"user\"}\n");

        var act = async () => await _sut.MigrateProviderAsync(chat.Id, Owner, "acme-model");

        await act.Should().ThrowAsync<InvalidOperationException>().WithMessage("*запрещён*");
        // Отказ ДО копирования: копия транскрипта не появилась НИГДЕ, кроме источника
        Directory.GetFiles(_tempDir, csid + ".jsonl", SearchOption.AllDirectories)
            .Should().HaveCount(1, "частичной записи нет — транскрипт не скопирован");
        chat.Provider.Should().Be("glm");
        chat.Model.Should().Be("glm-5.2");
    }

    [Fact]
    public async Task MigrationPaths_ПереходСЗапрещённогоКлючаНаРазрешённыйРаботает()
    {
        var project = MkLocalProject("m2");
        var chat = await MkLegacyForbiddenChatAsync(project, "m2");

        var updated = await _sut.MigrateProviderAsync(chat.Id, Owner, "glm-5.2");

        updated.Provider.Should().Be("glm",
            "запрет — на ЦЕЛЬ: с запрещённого ключа переходим на разрешённый");
        updated.Model.Should().Be("glm-5.2");
    }

    [Fact]
    public async Task MigrationPaths_СерверныйПроектФлагНеДействует_МиграцияРазрешена()
    {
        var project = MkServerProject("m3");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        chat.Model = "glm-5.2";
        chat.Provider = "glm";

        var updated = await _sut.MigrateProviderAsync(chat.Id, Owner, "acme-model");

        updated.Provider.Should().Be("acme", "в серверном проекте флаг не действует (ADR-016)");
    }

    // ── Карточка «Продолжить на …» (c2: provider_limit без запрещённых вариантов) ─────

    [Fact]
    public async Task MigrationPaths_КарточкаПродолжить_ЗапрещённыеВариантыНеПредлагаются()
    {
        var project = MkLocalProject("o1");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        chat.Provider = "acc-a";
        _pool.MarkExhausted("acc-a");
        _broadcaster.Clear();

        await _sut.OfferProviderFallbackAsync(chat.Id, null);

        var limit = _broadcaster.Session.Select(m => m.Message)
            .OfType<ProviderLimitMessage>().Single();
        limit.Providers.Should().NotContain(p => p.Key == "acme",
            "запрещённый провайдер не предлагается в локальном проекте (инвариант «нельзя выбрать или предложить»)");
        limit.Providers.Select(p => p.Key).Should().Contain(["glm", "kimi"]);
        limit.Providers.Should().OnlyContain(p => !string.IsNullOrEmpty(p.Model),
            "пустых предложений нет");
    }

    [Fact]
    public async Task MigrationPaths_КарточкаПродолжить_СерверныйПроектФлагНеДействует()
    {
        var project = MkServerProject("o2");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        chat.Provider = "acc-a";
        _pool.MarkExhausted("acc-a");
        _broadcaster.Clear();

        await _sut.OfferProviderFallbackAsync(chat.Id, null);

        var limit = _broadcaster.Session.Select(m => m.Message)
            .OfType<ProviderLimitMessage>().Single();
        limit.Providers.Select(p => p.Key).Should().Contain("acme",
            "в серверном проекте флаг не действует — acme предлагается как прежде");
    }

    [Fact]
    public async Task MigrationPaths_КарточкаПродолжить_ЦелейНет_НиПустогоПредложенияНиРассылки()
    {
        // Второй контейнер: единственный настроенный провайдер — скрытый, пул пуст.
        // «Целей нет» — карточка не рассылается вовсе (0 пустых предложений).
        var dir2 = Path.Combine(Path.GetTempPath(), "ccs_admission_empty_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir2);
        try
        {
            var config2 = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(dir2, "projects.json"),
                ["Session:AutoSaveSeconds"] = "0",
                ["DefaultProjectsPath"] = Path.Combine(dir2, "homes"),
                ["ClaudeUserProfileDir"] = Path.Combine(dir2, "claude-profile"),
                ["LlmProviders:acme:ApiKey"] = "acme-key",
                ["LlmProviders:acme:AnthropicBaseUrl"] = "https://acme.example.com/anthropic",
                ["LlmProviders:acme:HiddenInLocalProjects"] = "true",
                ["LlmProviders:acme:Models:0:Id"] = "acme-model",
            }).Build();
            var broadcaster2 = new TestSessionBroadcaster();
            using var host2 = SessionCoreTestHost.Build(dir2, s =>
            {
                s.AddSingleton<IConfiguration>(config2);
                s.AddSingleton<ClaudeHomeServer.Services.Composition.ISessionBroadcaster>(broadcaster2);
                s.AddSingleton(sp => new LlmProviderAvailability(
                    sp.GetRequiredService<LlmProviderRegistry>(),
                    sp.GetRequiredService<ClaudeSubscriptionPool>(),
                    sp.GetRequiredService<IConfiguration>()));
            });
            var projects2 = host2.Services.GetRequiredService<ProjectManager>();
            var pool2 = host2.Services.GetRequiredService<ClaudeSubscriptionPool>();
            var project = projects2.CreateLocal("LOC-empty", "/home/dev/proj-empty", Owner, "dev-2");
            var chat = await host2.Manager.CreateAsync(project.Id, ClaudeMode.Auto);
            chat.Provider = ClaudeSubscriptionPool.PrimaryKey;
            pool2.MarkExhausted(ClaudeSubscriptionPool.PrimaryKey);
            broadcaster2.Clear();

            await host2.Manager.OfferProviderFallbackAsync(chat.Id, null);

            broadcaster2.Session.Select(m => m.Message).OfType<ProviderLimitMessage>()
                .Should().BeEmpty("целей нет — ни рассылки, ни пустых вариантов");
        }
        finally { Helpers.TestFs.DeleteDirectoryResilient(dir2); }
    }

    // ── SuccessorPaths (ветвление — Blocker 1 ревью B3) ────────────────────────────────

    // Ветвление легитимного чата не должно ломаться флагом: преемник наследует запрещённую
    // пару источника, а НЕ выбирает её явно. Хелпер фабрики преемника раньше передавал
    // model: source.Model в CreateAsync — фабрика трактует унаследованное как явный выбор
    // и отклоняет запрещённую пару, преемник не создаётся вовсе. Мутация «вернуть передачу
    // model в CreateAsync» краснит тест.
    //
    // Хелпер приватный, и прод-путь BranchAsync в локальном (device-bound) проекте
    // отклоняется РАНЬШЕ фабрики — Capability-гейтом транскрипта (ADR-016, отказ закреплён
    // тестом Ветвление_ЯвныйОтказ_ДоДиска в SessionManagerLocalTranscriptTests), поэтому до
    // фабрики прод-путь в локальном проекте не доходит. Хелпер зовём рефлексией (прецедент —
    // FindResumeTranscript в SessionManagerLocalTranscriptTests): проверяется контракт самой
    // фабрики преемника «наследование ≠ явный выбор».
    [Fact]
    public async Task SuccessorBranching_НаследованнаяЗапрещённаяПараНеСпрашиваетДопуск()
    {
        var project = MkLocalProject("s1");
        var source = await MkLegacyForbiddenChatAsync(project, "s1");

        // Хелпер фабрики преемника — приватный метод ChatCreation (единственный вызов —
        // BranchAsync), берём роль ядра из тестового контейнера
        var creation = _host.Services.GetRequiredService<ChatCreation>();
        var method = typeof(ChatCreation).GetMethod("CreateSuccessorChatAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)
            ?? throw new InvalidOperationException("CreateSuccessorChatAsync не найден рефлексией");
        var task = (Task<Session>)method.Invoke(creation,
            [source, source.OwnerId, "ветка", null, null])!;
        var successor = await task;

        successor.Model.Should().Be("acme-model",
            "унаследованная пара — не явный выбор: фабрика преемника допуск не спрашивает (c1)");
        successor.Provider.Should().Be("acme");
        successor.ProjectId.Should().Be(source.ProjectId, "преемник остаётся в проекте источника");
        successor.Id.Should().NotBe(source.Id, "создан новый чат-преемник");
        _store.Sessions.Should().ContainKey(successor.Id, "преемник зарегистрирован в сторе");
    }

    // Blocker 1 ревью B3, круг 2: наследование пары должно доехать до РЕАЛЬНОГО корня профиля.
    // _profileRoot хода резолвится при старте из пары чата (CliRoute.ConfigRootFor) — преемник
    // с чужой (Pick'нутой пулом) парой навсегда потерял бы память разговора: --resume искал бы
    // транскрипт в чужом профиле. Здесь транскрипт источника заранее лежит по точной конвенции
    // {profileRoot}/projects/<flat-cwd>/<csid>.jsonl в профиле пары источника (acme); тест
    // убеждается, что пара преемника резолвит РОВНО этот корень и транскрипт по нему найден.
    // Мутация «вернуть отсутствие пары» (убрать providerKey+inheritPair) краснит тест дважды:
    // наследованная модель падает в гейт явного выбора (исключение), а без пары корень уезжает
    // в sub-профиль Pick'нутой подписки, где транскрипта нет.
    [Fact]
    public async Task SuccessorBranching_ПреемникЗапрещённойПары_РезолвитКореньПрофиляИсточника()
    {
        var project = MkLocalProject("s2");
        var source = await MkLegacyForbiddenChatAsync(project, "s2");

        var route = _host.Services.GetRequiredService<CliRoute>();
        var acmeRoot = route.ConfigRootFor(Owner, "acme");
        // Транскрипт seed-файлом в профиль пары источника (точная конвенция)
        var flat = string.Concat(project.RootPath.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
        var transcript = Path.Combine(acmeRoot, "projects", flat, "csid-br.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(transcript)!);
        File.WriteAllText(transcript, "{\"type\":\"user\"}\n");

        // Тот же приватный хелпер фабрики преемника, что и в круге 1, но с resumeSessionId:
        // преемник с csid источника обязан унаследовать пару и резолвить её корень
        var creation = _host.Services.GetRequiredService<ChatCreation>();
        var method = typeof(ChatCreation).GetMethod("CreateSuccessorChatAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)
            ?? throw new InvalidOperationException("CreateSuccessorChatAsync не найден рефлексией");
        var successor = await (Task<Session>)method.Invoke(creation,
            [source, source.OwnerId, "ветка", "csid-br", null])!;

        successor.Provider.Should().Be("acme", "пара источника наследуется точным значением (c1)");
        successor.Model.Should().Be("acme-model");
        successor.ClaudeSessionId.Should().Be("csid-br", "csid источника — якорь resume преемника");
        // Реальный корень профиля, от которого фабрика хода построит контекст преемника:
        // ровно тот, где лежит транскрипт источника — не Pick'нутый sub-профиль пула
        var successorRoot = route.ConfigRootFor(Owner, successor.Provider);
        ClaudeHomeServer.Services.Llm.Claude.TranscriptProbe.FindMainTranscriptExact(successorRoot, project.RootPath, "csid-br")
            .Should().Be(transcript,
                "преемник получает транскрипт источника (Blocker 1)");
    }

    // Blocker 2 ревью B3, круг 3: ПЕРСОНАЛЬНАЯ ветка преемника обязана стартовать процесс
    // парой источника. Корень профиля резолвится при старте (StartNewSessionAsync →
    // ConfigRootFor(ownerId, session.Provider)) и потом не исправляется; §11 переписывает
    // ТОЛЬКО поля — successor.Provider становится парой источника, поэтому пересчёт корня
    // ИЗ этих полей скрывал бы дефект (замечание вердикта №3 к тесту круга 2). Здесь
    // утверждается фактически замороженный корень (_profileRoot) запущенного адаптера и
    // нахождение транскрипта ровно по нему. Источник — чат персоны (модель персоны glm-5.2
    // → пара glm), поля перезаписаны на acme — рассинхрон пары из вердикта.
    // Мутация «убрать model/providerKey/inheritPair из персональной ветки
    // CreateSuccessorChatAsync» краснит тест: процесс стартует парой персоны (glm), корень
    // ConfigRootFor(Owner,"glm") ≠ acme-корня, FindMainTranscriptExact вернёт null.
    [Fact]
    public async Task SuccessorBranching_ПерсональныйПреемник_СтартПроцессаСКорнемПарыИсточника()
    {
        var project = MkLocalProject("s3");
        var personas = _host.Services.GetRequiredService<PersonaManager>();
        var persona = personas.Create(Owner, "Персона-преемник", null, null, null,
            "glm-5.2", null, PersonaScope.Project, project.Id, null, null, false);

        // Источник: чат персоны с перезаписанной парой (как MkLegacyForbiddenChatAsync —
        // старый чат пишет пару в поля в обход проверок).
        var source = await _sut.CreatePersonaChatAsync(Owner, persona.Id, ClaudeMode.Auto,
            name: "источник-персона");
        source.Model = "acme-model";
        source.Provider = "acme";

        var route = _host.Services.GetRequiredService<CliRoute>();
        var acmeRoot = route.ConfigRootFor(Owner, "acme");
        // Транскрипт источника seed-файлом по точной конвенции в профиль пары источника
        var flat = string.Concat(project.RootPath.Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-'));
        var transcript = Path.Combine(acmeRoot, "projects", flat, "csid-br.jsonl");
        Directory.CreateDirectory(Path.GetDirectoryName(transcript)!);
        File.WriteAllText(transcript, "{\"type\":\"user\"}\n");

        var creation = _host.Services.GetRequiredService<ChatCreation>();
        var method = typeof(ChatCreation).GetMethod("CreateSuccessorChatAsync",
            BindingFlags.NonPublic | BindingFlags.Instance)
            ?? throw new InvalidOperationException("CreateSuccessorChatAsync не найден рефлексией");
        var successor = await (Task<Session>)method.Invoke(creation,
            [source, source.OwnerId, "ветка", "csid-br", null])!;

        successor.Provider.Should().Be("acme", "§11 по-прежнему переписывает поля на источник");
        successor.Model.Should().Be("acme-model");
        successor.ClaudeSessionId.Should().Be("csid-br", "csid источника — якорь resume преемника");

        // Фактический корень старта процесса: _profileRoot адаптера заморожен при старте
        // парой, переданной в StartNewSessionAsync, и §11 на него не влияет.
        _store.Sessions.TryGetValue(successor.Id, out var entry).Should().BeTrue(
            "преемник зарегистрирован со стартовавшим процессом");
        var adapter = entry!.Process as ClaudeHomeServer.Services.Llm.FallbackLlmSessionAdapter;
        adapter.Should().NotBeNull("адаптер преемника — фолбэк-обёртка боевой фабрики");
        var actualRoot = (string)typeof(ClaudeHomeServer.Services.Llm.FallbackLlmSessionAdapter)
            .GetField("_profileRoot", BindingFlags.NonPublic | BindingFlags.Instance)!
            .GetValue(adapter)!;
        actualRoot.Should().Be(acmeRoot,
            "процесс преемника стартует от корня профиля пары источника, а не пары персоны (glm)");
        ClaudeHomeServer.Services.Llm.Claude.TranscriptProbe
            .FindMainTranscriptExact(actualRoot, project.RootPath, "csid-br")
            .Should().Be(transcript,
                "транскрипт ветки находится по фактическому корню старта (B3 круг 3, Blocker 2)");
    }

    // ── WriteRace (c4) ─────────────────────────────────────────────────────────────────

    [Fact]
    public async Task WriteRace_ПараллельныеРазрешённаяИЗапрещённаяСмены_СохраняетсяРазрешённая()
    {
        var project = MkLocalProject("r1");
        var chat = await _sut.CreateAsync(project.Id, ClaudeMode.Auto);
        chat.Model = "glm-5.2";
        chat.Provider = "glm";

        // Две смены одной сессии одновременно: разрешённая (glm → kimi) и запрещённая (glm → acme).
        // Секция записи (MigrateGate) строго упорядочивает их: итог от очерёдности не зависит —
        // запрещённая отклоняется в своей секции, разрешённая пишет свою пару.
        var allowed = _sut.MigrateProviderAsync(chat.Id, Owner, "kimi-model");
        var forbidden = _sut.MigrateProviderAsync(chat.Id, Owner, "acme-model");

        Exception? allowedEx = null;
        Exception? forbiddenEx = null;
        try { await allowed; } catch (Exception ex) { allowedEx = ex; }
        try { await forbidden; } catch (Exception ex) { forbiddenEx = ex; }

        // Отказ ровно один — у запрещённой смены; наруут идёт только контролируемый
        // InvalidOperationException (контроллеры переводят его в 400), не unexpected-исключение
        allowedEx.Should().BeNull("разрешённая смена проходит");
        forbiddenEx.Should().BeOfType<InvalidOperationException>()
            .Which.Message.Should().Contain("запрещён", "запрещённая цель отклоняется в секции записи");

        // Итог — разрешённая пара: запрещённая смена не оставила частичной записи
        chat.Provider.Should().Be("kimi");
        chat.Model.Should().Be("kimi-model");
    }
}