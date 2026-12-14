using System.Security.Cryptography;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Execution;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.OpenCodeClaudeAgent;

// OC-ISO OC-2B · история «opencode-claude-agent» — только на чтение (критерий c2).
// Сторож инварианта: «ни одно обращение к профилю — мимо EnsureNativeScope» —
// ОбращениеМимоОбласти_Отказ (все ветки гейта: привязка, ключ движка, владелец, проект,
// персона, ID по белому списку SessionIdGuard и равенство привязке) и
// КаноническийКореньСменилсяИлиСимлинк_Отказ (блокер D-OC-2B-3: сверка binding.RootPath
// с текущим каноническим корнем проекта — перенос/симлинк дают отказ, не чтение по
// устаревшему корню). Ветка и правка-откат
// — явный Unsupported (текст отказа, ноль новых чатов, ноль изменений на диске). Запись
// изнаружу невозможна: 0 маунтов профиля у наружной роли (У5) + у класса нет методов
// записи. Чтение чистое: профили обоих владельцев байтово не меняются (хеш до/после).
public sealed class ClaudeAgentHistoryTests : IAsyncLifetime
{
    private readonly string _root =
        Path.Combine(Path.GetTempPath(), "oc-history-" + Guid.NewGuid().ToString("N"));
    private string ProfilesRoot => Path.Combine(_root, "profiles");

    public Task InitializeAsync()
    {
        Directory.CreateDirectory(_root);
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
        return Task.CompletedTask;
    }

    // Валидный контекст обращения: привязка четвёртого ключа с заполненной областью
    // (владелец, проект, персона, канонический корень, родной ID).
    private Session ValidSession(string nativeId = "abc-123_XY", string owner = "owner-A",
        string? projectId = "p-1", string? personaId = null, string root = "/work/projA",
        string harnessKey = ClaudeAgentHarness.Key) => new()
        {
            Id = Guid.NewGuid().ToString(),
            OwnerId = owner,
            ProjectId = projectId,
            PersonaId = personaId,
            HarnessBinding = new SessionHarnessBinding
            {
                HarnessKey = harnessKey,
                NativeSessionId = nativeId,
                OwnerId = owner,
                ProjectId = projectId,
                RootPath = root,
                PersonaId = personaId,
                Attempt = 1,
                Version = 2,
                BoundAtUtc = DateTime.UtcNow,
            },
        };

    // Посев транскрипта владельца по конвенции раскладки профиля Claude
    // (<ProfilesRoot>/<owner>/projects/<mangled-root>/<id>.jsonl; мангл «/work/projA»
    // — «-work-projA», считается ВРУЧНУЮ, не копией кода теста).
    private string PlantTranscript(string owner, string nativeId, string content,
        string mangledRoot = "-work-projA")
    {
        var dir = Path.Combine(ProfilesRoot, owner, "projects", mangledRoot);
        Directory.CreateDirectory(dir);
        var path = Path.Combine(dir, nativeId + ".jsonl");
        File.WriteAllText(path, content);
        return path;
    }

    // Снимок каталога: относительные пути + SHA-256 каждого файла (байтовая идентичность).
    // Каталог может ещё не существовать (посев не производился) — снимок пуст.
    private static List<(string Path, string Hash)> SnapshotDir(string dir)
    {
        var result = new List<(string, string)>();
        if (!Directory.Exists(dir)) return result;
        foreach (var file in Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories)
                     .OrderBy(f => f, StringComparer.Ordinal))
        {
            using var sha = SHA256.Create();
            var hash = Convert.ToBase64String(sha.ComputeHash(File.ReadAllBytes(file)));
            result.Add((Path.GetRelativePath(dir, file), hash));
        }
        return result;
    }

    // История с швом канонического корня (блокер D-OC-2B-3): резолвер отвечает ТЕКУЩИМ
    // каноническим корнем проекта (как SessionStore.CanonicalNativeRoot: стор проектов →
    // SafePath.Canonical). По умолчанию — корень ValidSession (совпадение: гейт пропускает);
    // тесты расхождения передают свой корень (или null — чат вне проекта).
    private ClaudeAgentHistory NewHistory(string? currentRoot = "/work/projA") =>
        new(ProfilesRoot, _ => currentRoot);

    // ─── c2: ветка и правка-откат — явный Unsupported ───────────────────────────────────────

    [Fact]
    public void ВеткаИПравкаОткат_ЯвныйОтказ()
    {
        var history = NewHistory();
        var session = ValidSession();
        var before = SnapshotDir(ProfilesRoot);

        var branch = history.Branch(session);
        var rollback = history.EditRollback(session);

        // Явный отказ операции: Unsupported — ПЕРВЫЙ член (fail-closed и в моках),
        // тексты отказа постоянны и видны человеку.
        ((int)ClaudeAgentHistoryOutcome.Unsupported).Should().Be(0,
            "Unsupported — первый член: default = отказ (образец SteerOutcome)");
        branch.Should().Be(ClaudeAgentHistoryOutcome.Unsupported);
        rollback.Should().Be(ClaudeAgentHistoryOutcome.Unsupported);
        ClaudeAgentHistory.BranchRefusalText.Should().NotBeNullOrWhiteSpace();
        ClaudeAgentHistory.EditRollbackRefusalText.Should().NotBeNullOrWhiteSpace();
        ClaudeAgentHistory.BranchRefusalText.Should().Contain("OC-3D");
        ClaudeAgentHistory.EditRollbackRefusalText.Should().Contain("OC-3D");

        // Ноль новых чатов и ноль изменений на диске: операция не порождает сессий
        // и ничего не пишет (проверка — побайтовый снимок до/после).
        SnapshotDir(ProfilesRoot).Should().Equal(before,
            "ветка/правка-откат не меняют профиль и не создают новых чатов");
    }

    // ─── c2: запись изнаружу невозможна (У5): 0 маунтов профиля + нет API записи ───────────

    [Fact]
    public void ЗаписьИзНаружного_ОтказФС()
    {
        // (a) Таблица маунтов пары: у НАРУЖНОЙ роли 0 маунтов профиля владельца (У5) —
        // внешняя сторона пары до профиля физически не дотягивается.
        var ctx = new SplitMountContext(
            StandRoot: Path.Combine(_root, "stand"),
            ProfilesRoot: ProfilesRoot,
            ProjectRoot: Path.Combine(_root, "project"),
            SocketDir: Path.Combine(_root, "stand", "wire"),
            ClaudeBinaryPath: Path.Combine(_root, "stand", "claude"),
            StubScriptPath: Path.Combine(_root, "stand", "stub.mjs"),
            OpencodeConfigDir: Path.Combine(_root, "stand", "opencode-config"));
        var outer = SplitMountPolicy.AllowedMounts(SplitHostRole.Outer, ctx, "owner-A");
        outer.Should().NotContain(m => m.ContainerPath == SplitMountPolicy.ProfileContainerPath,
            "у наружной роли 0 маунтов профиля (У5)");
        outer.Should().NotContain(m => m.HostPath.StartsWith(ProfilesRoot, StringComparison.Ordinal),
            "профиль владельца не монтируется наружной роли ни одним томом (У5)");
        // Внутренняя роль — ровно один каталог профиля (для контраста: маунт там ЕСТЬ).
        var inner = SplitMountPolicy.AllowedMounts(SplitHostRole.Inner, ctx, "owner-A");
        inner.Should().Contain(m => m.ContainerPath == SplitMountPolicy.ProfileContainerPath);

        // (b) У класса истории НЕТ методов записи — только чтение и явные отказы
        // (read-only по построению, а не по обещанию).
        var methodNames = typeof(ClaudeAgentHistory)
            .GetMethods(System.Reflection.BindingFlags.Public
                        | System.Reflection.BindingFlags.Instance
                        | System.Reflection.BindingFlags.DeclaredOnly)
            .Select(m => m.Name)
            .OrderBy(n => n, StringComparer.Ordinal)
            .ToList();
        // У класса истории нет API записи/добавления/изменения:
        methodNames.Should().Equal(new[] { "Branch", "EditRollback", "ReadAsync" });
    }

    // ─── c2: обращение мимо области — отказ (сторож инварианта OC-2B) ──────────────────────

    [Fact]
    public async Task ОбращениеМимоОбласти_Отказ()
    {
        var history = NewHistory();
        PlantTranscript("owner-A", "abc-123_XY", "транскрипт-A");

        // Без привязки к движку — область истории не определима.
        var noBinding = new Session { Id = Guid.NewGuid().ToString(), OwnerId = "owner-A" };
        (await Record.ExceptionAsync(() => history.ReadAsync(noBinding)))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Чужой ключ движка в привязке — история чужого движка не читается.
        var foreign = ValidSession(harnessKey: HarnessContract.ClaudeCode);
        (await Record.ExceptionAsync(() => history.ReadAsync(foreign)))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>()
            .Which.Message.Should().Contain("claude-code");

        // Чужой владелец (callerOwnerId): профиль чужого владельца не читается (U13).
        var valid = ValidSession();
        (await Record.ExceptionAsync(() => history.ReadAsync(valid, callerOwnerId: "owner-B")))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Проект чата сменился после привязки — область устарела (в сессии другой проект,
        // чем в зафиксированной привязке).
        var movedProject = ValidSession();
        movedProject.ProjectId = "p-2";
        (await Record.ExceptionAsync(() => history.ReadAsync(movedProject)))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Персона чата сменилась после привязки — область устарела.
        var movedPersona = ValidSession();
        movedPersona.PersonaId = "persona-new";
        (await Record.ExceptionAsync(() => history.ReadAsync(movedPersona)))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Запрошенный ID не равен привязке — чужой ID в путь транскрипта не подставляется.
        (await Record.ExceptionAsync(() => history.ReadAsync(valid, nativeId: "other-id-1")))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Битый/опасный ID — белый список SessionIdGuard («..» и разделители отсеяны).
        (await Record.ExceptionAsync(() => history.ReadAsync(valid, nativeId: "../evil")))
            .Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Каждый отказ — ДО чтения: посеянный транскрипт не выдан никому из отказов.
        // (Успешное чтение той же области — в ЧтениеНеМеняетПрофили_ХешДоПосле.)
    }

    // ─── D-OC-2B-3: гейт сверяет канонический корень — перенос/симлинк дают отказ ──────────

    [Fact]
    public async Task КаноническийКореньСменилсяИлиСимлинк_Отказ()
    {
        // Транскрипт посеян по СТАРОМУ корню (мангл «-work-projA»): чтение по устаревшему
        // корню дало бы данные — гейт обязан отказать ДО чтения (оригинал SessionStore.cs:
        // 1518-1521: перенос корня или симлинк → каноническая форма сменилась → отказ).
        PlantTranscript("owner-A", "abc-123_XY", "транскрипт-A");

        // Корень проекта перенесён после привязки: текущий канонический корень (стор
        // проектов) не совпадает с binding.RootPath — отказ, транскрипт не читается.
        var moved = NewHistory("/work/projA-moved");
        var exMoved = await Record.ExceptionAsync(() => moved.ReadAsync(ValidSession()));
        exMoved.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
        exMoved!.Message.Should().Contain("корень проекта сменился");

        // Корень «уехал через симлинк»: привязка зафиксировала канонический корень до
        // подмены, текущая каноническая форма (SafePath.Canonical — резолвер) указывает
        // в другое место — та же сверка, тот же отказ.
        var symlinked = NewHistory("/real/projA");
        var exLink = await Record.ExceptionAsync(() => symlinked.ReadAsync(ValidSession()));
        exLink.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
        exLink!.Message.Should().Contain("симлинк");

        // Чат вне проекта (резолвер вернул null): зафиксированный корень в привязке есть —
        // расхождение с null тоже отказ (оригинал: null != boundRoot — fail-closed).
        var noProject = NewHistory(null);
        var exNull = await Record.ExceptionAsync(() => noProject.ReadAsync(ValidSession()));
        exNull.Should().BeOfType<ClaudeAgentHistoryRefusedException>();

        // Контроль: корень совпадает — гейт пропускает, чтение состоялось (сверка не
        // запечатывает область целиком).
        var read = await NewHistory().ReadAsync(ValidSession());
        read.Content.Should().Be("транскрипт-A");
    }

    // ─── RP-2B п.3: владелец — строгий один сегмент пути (путь-инъекция) ────────────────────
    // ownerId попадает в путь транскрипта КАК каталог профиля: разделители и «.»/«..»
    // отсеиваются гейтом ДО построения пути (та же семантика, что у валидации владельца
    // ClaudeAgentProcess.cs:161–165). Источник ownerId серверный, но гейт fail-closed
    // по построению — не по доверию к источнику.
    [Fact]
    public async Task ВладелецСРазделителями_ОтказДоПостроенияПути()
    {
        var history = NewHistory();
        foreach (var evil in new[] { "../evil", "a/b", @"a\b", ".", ".." })
        {
            // Злонамеренный владелец и в сессии, и в привязке (владельцы совпадают —
            // дальше вступает сегментная проверка).
            var session = ValidSession(owner: evil);
            var ex = await Record.ExceptionAsync(() => history.ReadAsync(session));
            ex.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
            ex!.Message.Should().Contain("один сегмент пути", $"владелец «{evil}»");
        }
        // Контроль: обычный владелец — гейт проходит (область пуста: Content null, не отказ).
        var read = await history.ReadAsync(ValidSession());
        read.Content.Should().BeNull();
    }

    // ─── RP-2B п.13: сбой резолвера канонического корня — отказ области, не сырое исключение ─
    [Fact]
    public async Task СбойРезолвераКорня_ОтказСПричиной()
    {
        // Резолвер (шов стора проектов) бросает: fail-closed сохранён, но сбой
        // ПЕРЕВОДИТСЯ в отказ области с причиной — сырое исключение шва наружу
        // не выходит, внутренняя ошибка сохранена.
        var history = new ClaudeAgentHistory(ProfilesRoot,
            _ => throw new IOException("стор проектов недоступен"));
        var ex = await Record.ExceptionAsync(() => history.ReadAsync(ValidSession()));
        ex.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
        ex!.Message.Should().Contain("сбой резолвера");
        ex.InnerException.Should().BeOfType<IOException>();
    }

    // ─── RP-2B п.14: порядок пунктов гейта — как в оригинале (проект → корень → персона) ────
    [Fact]
    public async Task ДвойноеНарушение_ТекстОтказаКакВоригинале()
    {
        // Двойное нарушение: корень сменился И персона сменилась. Оригинал
        // SessionStore.cs:1515–1525 проверяет корень РАНЬШЕ персоны — при двойном
        // нарушении текст отказа про корень. До правки гейт истории проверял персона
        // раньше корня: наблюдаемое расхождение — только текст отказа при двойном
        // нарушении; теперь он как в оригинале.
        var history = NewHistory("/work/projA-moved"); // текущий канонический корень ≠ привязке
        var both = ValidSession();
        both.PersonaId = "persona-new"; // персона сессии — новая, в привязке — старая (null)
        var ex = await Record.ExceptionAsync(() => history.ReadAsync(both));
        ex.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
        ex!.Message.Should().Contain("корень проекта сменился",
            "двойное нарушение: отказ про корень (порядок оригинала), а не про персона");

        // Обязательность RootPath — документированное расхождение с оригиналом: там
        // пустой корень «сверять не с чем» (пункт пропускается, SessionStore.cs:1518),
        // здесь путь транскрипта строится из RootPath — без него явный отказ.
        var noRoot = ValidSession();
        noRoot.HarnessBinding!.RootPath = null;
        var exNoRoot = await Record.ExceptionAsync(() => history.ReadAsync(noRoot));
        exNoRoot.Should().BeOfType<ClaudeAgentHistoryRefusedException>();
        exNoRoot!.Message.Should().Contain("не зафиксирован");
    }

    // ─── c2: чтение чистое — профили обоих владельцев байтово не меняются ───────────────────

    [Fact]
    public async Task ЧтениеНеМеняетПрофили_ХешДоПосле()
    {
        var plantedA = PlantTranscript("owner-A", "abc-123_XY", "транскрипт-A");
        PlantTranscript("owner-A", "other-1", "второй-транскрипт-A");
        PlantTranscript("owner-B", "xyz-789", "транскрипт-B");
        var ownerA = Path.Combine(ProfilesRoot, "owner-A");
        var ownerB = Path.Combine(ProfilesRoot, "owner-B");
        var beforeA = SnapshotDir(ownerA);
        var beforeB = SnapshotDir(ownerB);

        var history = NewHistory();
        var read = await history.ReadAsync(ValidSession("abc-123_XY"));

        read.NativeSessionId.Should().Be("abc-123_XY");
        read.Content.Should().Be("транскрипт-A");
        read.TranscriptPath.Should().Be(plantedA);

        // Чтение НЕ меняет ни профиль читателя, ни профиль чужого владельца (хеши до/после).
        SnapshotDir(ownerA).Should().Equal(beforeA, "профиль владельца байтово не изменён (чтение чистое)");
        SnapshotDir(ownerB).Should().Equal(beforeB, "профиль ЧУЖОГО владельца байтово не изменён (c2)");

        // Транскрипта нет — Content null (не ошибка), и ничего НЕ создаётся.
        var missing = await history.ReadAsync(ValidSession("missing-1"));
        missing.Content.Should().BeNull("отсутствующий транскрипт — не ошибка, а null (не подделка)");
        File.Exists(missing.TranscriptPath).Should().BeFalse("чтение не создаёт файл транскрипта");
        SnapshotDir(ownerA).Should().Equal(beforeA);
    }
}