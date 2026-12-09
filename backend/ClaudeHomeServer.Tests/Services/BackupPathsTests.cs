using ClaudeHomeServer.Services.AudioEditor;
using ClaudeHomeServer.Services.VideoEditor;
using ClaudeHomeServer.Services.Backup;
using ClaudeHomeServer.Services.ImageEditor;
using ClaudeHomeServer.Services.Notes;
using ClaudeHomeServer.Services.Spend;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Состав архива и допустимость папки назначения. Обе вещи тихо опасны: лишний файл в
// архиве уезжает в облако (креденшалы), а неудачная папка либо утекает архив в песочницу
// и в базу знаний, либо кладёт бэкап внутрь того, что бэкапим.
public class BackupPathsTests
{
    [Theory]
    [InlineData("users.json")]
    [InlineData("sessions.json")]
    [InlineData("sessions/abc/history.json")]
    [InlineData("personas.json")]
    [InlineData("notes/user1/Заметка.md")]
    [InlineData("instance-id.txt")]
    // Стор «Личного» (ADR-040 §1.4): в корне data, не секрет и не временный — едет в архив
    [InlineData("personal-projects.json")]
    [InlineData("handle-migration-v1.done")]
    [InlineData(".personas-project-bindings-migrated")]
    // Паспорта изменений (ADR-004): невосстановимы (сырьё — история чатов), в архив по
    // умолчанию — исключений и секретов стор не содержит (SecretRedactor вычищает до сохранения)
    [InlineData("dossiers/owner1/project1.json")]
    [InlineData("dossiers/owner1/project1.archive.jsonl")]
    [InlineData("dossiers/state.json")]
    // Репозитории встроенного Forgejo — едут, исключены только ключи хоста SSH
    [InlineData("forgejo/git/repositories/andrey/ai-home.git/HEAD")]
    [InlineData("forgejo/gitea/gitea.db")]
    // Вложения и пакеты Forgejo — данные пользователей, не кеш (исключены только артефакты CI)
    [InlineData("forgejo/gitea/attachments/ab/cd/abcd-0123.png")]
    [InlineData("forgejo/gitea/packages/0f/1e/0f1e2d3c")]
    [InlineData("forgejo/gitea/actions_log/andrey/ai-home/01/720.log.zst")]
    public void СтейтИМаркерыМиграций_ПопадаютВАрхив(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeTrue();
    }

    // Каталог материалов предмета (К2c, разрез «Знания репетитора» §2): данные ребёнка —
    // опись, оригиналы и извлечённый текст. В архив по умолчанию (исключений ShouldInclude
    // для него нет) и не секретный (в реестре секретов его нет). Стор, который его писал,
    // удалён (Х-W4-28, решение 68), сторож остаётся: каталог мог остаться на диске —
    // оставшиеся данные обязаны доехать в архив.
    [Fact]
    public void МатериалыПредмета_ПопадаютВАрхив_ИНеСекреты()
    {
        var root = "child-subjects"; // бывший DirName удалённого стора
        BackupPaths.ShouldInclude($"{root}/kid-a/math/materials.json").Should().BeTrue();
        BackupPaths.ShouldInclude($"{root}/kid-a/math/files/m_000000000001.pdf").Should().BeTrue();
        BackupPaths.ShouldInclude($"{root}/kid-a/math/text/m_000000000001.txt").Should().BeTrue();

        // Служебный временный файл атомарной записи описи (.tmp — общее исключение мусора) — вне архива.
        BackupPaths.ShouldInclude($"{root}/kid-a/math/materials.json.tmp").Should().BeFalse();

        // Секретом он не стал: ни корень каталога, ни имя описи не входят в реестр секретов.
        BackupPaths.SecretFileNames.Should().NotContain(root);
        BackupPaths.SecretFileNames.Should().NotContain("materials.json");
    }

    [Theory]
    // OAuth-токены аккаунтов — основной архив уезжает в облако
    [InlineData("claude-profiles/deepseek/.credentials.json")]
    [InlineData("sandbox-profiles/user1/.credentials.json")]
    // Синканные плагины и кеши профиля восстанавливаются сами
    [InlineData("claude-profiles/glm/plugins/omc/skill.md")]
    [InlineData("claude-profiles/glm/settings.json")]
    public void ВнутриПрофилей_ВсеКромеТранскриптов_Исключено(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Theory]
    [InlineData("claude-profiles/deepseek/projects/C--GIT-repo/abc.jsonl")]
    [InlineData("sandbox-profiles/user1/projects/-projects-demo/def.jsonl")]
    public void ТранскриптыПрофилей_ПопадаютВАрхив(string path)
    {
        // Без них у чатов сторонних провайдеров и песочницы не работает --resume,
        // а восстановить их больше неоткуда
        BackupPaths.ShouldInclude(path).Should().BeTrue();
    }

    [Theory]
    [InlineData("logs/server.log")]
    [InlineData("sandbox-tmp/turn-1/mcp.json")]
    // Снимки промпта ходов — диагностический лог, восстанавливать нечего
    [InlineData("prompt-snapshots/chat1/1700000000000-abcd.json.gz")]
    // Память прошлых сборок — подсказка процента, привязана к путям этой машины
    [InlineData("build-memory/app.csproj-0123456789abcdef-fedcba9876543210.json")]
    // Производный поисковый индекс чатов (ChatSearch, CS-4): FTS5-кеш содержимого,
    // после restore пересобирается reconcile'ом. WAL/SHM живут в том же корне.
    [InlineData("chat-search/index.db")]
    [InlineData("chat-search/index.db-wal")]
    [InlineData("chat-search/index.db-shm")]
    [InlineData("backups/ccs-old.zip")]
    [InlineData("backups-secrets/ccs-secrets-1.zip")]
    [InlineData(".backup-staging/users.json")]
    // Ключи хоста SSH Forgejo — приватные и нечитаемые для сервера (root, 600)
    [InlineData("forgejo/ssh/ssh_host_rsa_key")]
    [InlineData("forgejo/ssh/ssh_host_ed25519_key.pub")]
    // Рабочая очередь Forgejo (LevelDB) — живой контейнер держит LOCK
    [InlineData("forgejo/gitea/queues/common/LOCK")]
    // Поисковый индекс Forgejo (bleve/bolt) — тоже под блокировкой, пересобирается
    [InlineData("forgejo/gitea/indexers/issues.bleve/store/root.bolt")]
    // Артефакты CI-прогонов Forgejo — пересобираемый кеш со своим сроком жизни
    [InlineData("forgejo/gitea/actions_artifacts/720/76693.chunk")]
    [InlineData("forgejo/gitea/actions_artifacts/tmp720/720-76693-0-22032.chunk")]
    [InlineData("backup-state.json")]
    [InlineData("projects.json.abc123.tmp")]
    [InlineData("users.json.corrupt-20260101-000000.bak")]
    // Копия исходника при частичном подъёме стора — дубликат живого файла (на проде
    // sessions.json это ~2 МБ), в архив не едет
    [InlineData("sessions.json.partial-20260921-153000.bak")]
    [InlineData("personal-projects.json.partial-20261113-120000.bak")]
    [InlineData("personal-projects.json.corrupt-20261113-120000.bak")]
    // Корзина синка профилей — мусорная зона с TTL, восстановлению не подлежит
    [InlineData(".sync-trash/deepseek/2026-09-02T11-30-00Z/CLAUDE.md")]
    [InlineData(".sync-trash/deepseek/2026-09-02T11-30-00Z/rules/extra.md")]
    public void МусорИСлужебное_Исключены(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Fact]
    public void ЗамерыПостановкиЗадач_Исключены()
    {
        // Наблюдение, а не настройка (как mcp-status.json): растёт линейно с числом
        // запусков, восстанавливать нечего
        BackupPaths.ShouldInclude("spend/task-prompts.jsonl").Should().BeFalse();
        // А сама аналитика расхода — данные, которых больше нигде нет: она в архив едет
        BackupPaths.ShouldInclude("spend/turns-2026-08-09.jsonl").Should().BeTrue();
        BackupPaths.ShouldInclude("spend/daily.json").Should().BeTrue();
    }

    // Сторож связки пары «константа вертикали ↔ литерал в спине» (по образцу DockerPathMapperTests,
    // раздел SystemPrompts). Без него переименование `TaskPromptMetricsStore.FileName` или
    // `DirName` осталось бы незамеченным: литерал "spend"/"task-prompts.jsonl" в BackupPaths
    // тихо протухнет, и метрики промптов поедут в облачный архив как обычная аналитика.
    // Main не имеет ProjectReference на Spend.dll, поэтому прямая ссылка через константы
    // невозможна — связь держит тест: имена сравниваются через ShouldInclude, который
    // читает литералы, против актуальных значений TaskPromptMetricsStore.
    [Fact]
    public void ЛитералыВBackupPaths_СовпадаютСКонстантамиВертикали()
    {
        // Составной путь, который BackupPaths.ShouldInclude читает как
        // {root="spend", file="task-prompts.jsonl"}.
        var composite = string.Join('/', TaskPromptMetricsStore.DirName, TaskPromptMetricsStore.FileName);

        composite.Should().Be("spend/task-prompts.jsonl",
            $"константы вертикали изменились — обнови литералы в BackupPaths.ShouldInclude " +
            $"(DirName='{TaskPromptMetricsStore.DirName}', FileName='{TaskPromptMetricsStore.FileName}')");

        BackupPaths.ShouldInclude(composite).Should().BeFalse(
            "имя в Spend должно оставаться исключением облачного архива: это наблюдение, не настройка");
    }

    [Fact]
    public void РедакторКартинок_РабочаяПапкаИсключена_ЖурналТратЕдет()
    {
        // Варианты и маски сеансов правки — кеш на 7 дней весом до гигабайт
        BackupPaths.ShouldInclude("image-editor/user-1/job-1/v1.png").Should().BeFalse();
        // Траты редактора — деньги, других копий у них нет: журнал в корне data едет в архив
        BackupPaths.ShouldInclude("image-editor-spend.jsonl").Should().BeTrue();
    }

    [Fact]
    public void РедакторКартинок_СостояниеЧатовКартинкиИсключено()
    {
        // Состояние редактора чата картинки (ADR-018 §2) — TTL-кеш рядом с вариантами; имена
        // берём из констант Core, которые читает и сам модуль редактора
        var dir = $"{ImageEditorPaths.WorkspaceDirName}/user-1/{ImageEditorPaths.ChatsDirName}";
        BackupPaths.ShouldInclude($"{dir}/0f3c9a.json").Should().BeFalse();
        BackupPaths.ShouldInclude($"{dir}/0f3c9a.mask.png").Should().BeFalse();
    }

    [Fact]
    public void ОбучающиеФотоПерсонажа_БиометрияИсключена()
    {
        var dir = $"{ImageEditorPaths.TrainingDirName}/owner/project/anya";
        BackupPaths.ShouldInclude($"{dir}/0123456789abcdef.png").Should().BeFalse();
        BackupPaths.ShouldInclude($"{ImageEditorPaths.TrainingDirName}/owner/project/anya").Should().BeFalse();
    }

    [Fact]
    public void МодульЗвук_РабочаяПапкаИсключена_НитиИПрефыЕдут()
    {
        // Файлы вариантов задач — кеш на 7 дней (ADR-021 §2); имя из константы Core, её же
        // читает модуль «Звук»
        var job = $"{AudioEditorPaths.WorkspaceDirName}/user-1/job-1";
        BackupPaths.ShouldInclude($"{job}/v1.mp3").Should().BeFalse();
        BackupPaths.ShouldInclude($"{job}/stems/vocals.wav").Should().BeFalse();
        // Нити и префы — другие корни: карточка в ленте живёт бессрочно, выбор человека тоже
        BackupPaths.ShouldInclude("audio-threads/user-1/session-1.json").Should().BeTrue();
        BackupPaths.ShouldInclude("audio-editor-prefs/user-1/personal.json").Should().BeTrue();
    }

    [Fact]
    public void МодульВидео_РабочаяПапкаИсключена_НитиИПрефыЕдут()
    {
        var job = $"{VideoEditorPaths.WorkspaceDirName}/user-1/job-1";
        BackupPaths.ShouldInclude($"{job}/v1.mp4").Should().BeFalse();
        BackupPaths.ShouldInclude($"{job}/poster.jpg").Should().BeFalse();
        BackupPaths.ShouldInclude("video-threads/user-1/session-1.json").Should().BeTrue();
        BackupPaths.ShouldInclude("video-editor-prefs/user-1/personal.json").Should().BeTrue();
        BackupPaths.ShouldInclude("video-films/user-1/p-1/ab12.json").Should().BeTrue();
    }

    [Fact]
    public void СтатусыMcpСерверов_Исключены()
    {
        // Наблюдение, а не настройка: восстановленное из архива, оно описывает состояние
        // чужой машины в прошлом. Заново приедет из первого же system/init
        BackupPaths.ShouldInclude("mcp-status.json").Should().BeFalse();
        // А сам реестр серверов — настройка, он в архив едет (секретов в нём нет)
        BackupPaths.ShouldInclude("mcp-servers.json").Should().BeTrue();
    }

    [Fact]
    public void КешКартПланов_Исключен()
    {
        // Карта восстановима одним вызовом по кнопке «Собрать схему» — кеш, не данные
        BackupPaths.ShouldInclude("plan-maps.json").Should().BeFalse();
    }

    // Журнал истории медиа-генераций (шаг 2): кеш превью, восстанавливать нечего;
    // включая подпапку thumbs (шаг 3)
    [Theory]
    [InlineData("local-media-history/2026-10-15.jsonl")]
    [InlineData("local-media-history/thumbs/ab12.png")]
    public void ЖурналИсторииМедиа_Исключён(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Fact]
    public void СнимокСпискаHiggsfield_Исключен()
    {
        // Кеш tools/list, который прокси пишет при каждом успешном опросе апстрима.
        // Секретов нет, но восстанавливать из облака бесполезно: список всё равно
        // устаревший, а первый же успешный handshake перезапишет файл. Переехавший
        // из бэкапа снимок заставит ходы 30 мин жить на чужой версии схем — это
        // регрессия, а не польза.
        BackupPaths.ShouldInclude("higgsfield-tools.json").Should().BeFalse();
    }

    [Fact]
    public void РеестрPid_Исключен()
    {
        // Восстановленный список PID заставил бы следующий старт убить по протухшим
        // номерам всё, что зовётся claude/node — включая чужие dev-серверы на машине
        BackupPaths.ShouldInclude("server-pids.txt").Should().BeFalse();
    }

    [Theory]
    [InlineData("code-graphs/ab12cd/cache/compilation.bin")]
    [InlineData("code-graphs/ab12cd/cache/sub/tree.bin")]
    public void КешCodeGraph_Исключён(string path)
    {
        // Кеш графа пересобирается из исходников — в облачный архив не едет
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Fact]
    public void ГрафCodeGraph_ПопадаетВАрхив()
    {
        // А вот сам graph.json невосстановим без перестроения Roslyn — его бэкапим
        BackupPaths.ShouldInclude("code-graphs/ab12cd/graph.json").Should().BeTrue();
    }

    [Theory]
    // Производный read-cache больших историй (волна 3 «Быстродействие чатов», C1):
    // всё под history-cache — сегменты и манифест, целиком пересобираемые из источника
    [InlineData("sessions/abc123/history-cache/current.json")]
    [InlineData("sessions/abc123/history-cache/20261201235900/manifest.json")]
    [InlineData("sessions/abc123/history-cache/20261201235900/00000000.json")]
    public void СегментныйКешИстории_Исключён(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Theory]
    // Сам источник под той же папкой сессии остаётся в архиве: он единственный источник
    // истины; формат архива не менялся — BackupSchema.Version не тронут
    [InlineData("sessions/abc123/history.json")]
    [InlineData("sessions/abc123/pending.json")]
    public void ИсторияСессии_ПопадаетВАрхив(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeTrue();
    }

    [Theory]
    [InlineData("pages/Общее/X.md")] // страница раздела
    [InlineData("keeper/manifest/common.json")] // манифест: без него сверка после restore даёт ложный drift
    [InlineData("keeper/log.jsonl")] // журнал: единственный носитель отката между бэкапами
    public void Вики_СтраницыИХранительПопадаютВАрхив(string underOwner)
    {
        // Сторож ADR-035 §13: корень «wiki» в BackupPaths не исключён — и не должен
        // стать исключением незаметно. Имя корня — из константы WikiPaths.DirName,
        // её же читает гейт записи: переименование корня покраснило бы и гейт, и этот тест.
        var path = $"{WikiPaths.DirName}/user-1/{underOwner}";
        BackupPaths.ShouldInclude(path).Should().BeTrue();
    }

    [Theory]
    [InlineData("modules/viaduct/dist/index.html")]
    [InlineData("modules/viaduct/dist/assets/index-x81WCr2c.js")]
    [InlineData("modules/Viaduct/dist/.viaduct-build.json")]
    public void СборкаViaduct_Исключена(string path)
    {
        // Воспроизводимый кеш build-viaduct.ps1 — пересобирается скриптом, не данные
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    [Fact]
    public void МанифестВнешнегоМодуля_ПопадаетВАрхив()
    {
        // Исключение узкое: соседние modules/{id}/module.json — настройка, её бэкапим
        BackupPaths.ShouldInclude("modules/echo/module.json").Should().BeTrue();
    }

    [Theory]
    [InlineData("jwt-secret.txt")]
    [InlineData("vapid-keys.json")]
    [InlineData("module-keys.json")]
    [InlineData("media-gateway.json")] // хеши ключей инсталляции шлюза (К2): в облако не едут
    [InlineData("local-media-provider-secret.json")] // ключ площадки к шлюзу (К4): в облако не едет
    public void Секреты_ВОсновнойАрхивНеПопадают(string path)
    {
        BackupPaths.ShouldInclude(path).Should().BeFalse();
    }

    // --- Валидация папки назначения ---

    // Пути строим от временной папки, а не литералами «C:\…»: Path.IsPathRooted
    // платформозависим, и на Linux (там гоняется CI) Windows-путь абсолютным
    // не считается — валидация отвергала бы его раньше проверяемого правила,
    // а тесты «путь годен» падали бы по постороннему поводу.
    private static readonly string Root = Path.GetTempPath();
    private static readonly string BaseDir = Path.Combine(Root, "ccs-app");
    private static readonly string DataDir = Path.Combine(BaseDir, "data");
    private static readonly string ProjectRoot = Path.Combine(Root, "ccs-repo");
    private static readonly string SandboxRoot = Path.Combine(Root, "ccs-sandbox");

    [Fact]
    public void ПапкаВнутриПроекта_Отклоняется()
    {
        // Файловый ватчер проиндексировал бы архивы документами в базу знаний Dify
        var error = BackupPaths.ValidateBackupPath(
            Path.Combine(ProjectRoot, "backups"), DataDir, BaseDir, [ProjectRoot], null);

        error.Should().NotBeNull();
    }

    [Fact]
    public void ПапкаВнутриПесочницы_Отклоняется()
    {
        // Корень песочницы монтируется в контейнер целиком — архив со всеми данными
        // всех пользователей стал бы читаемым изнутри
        var error = BackupPaths.ValidateBackupPath(
            Path.Combine(SandboxRoot, "backups"), DataDir, BaseDir, [], SandboxRoot);

        error.Should().NotBeNull();
    }

    [Fact]
    public void ПапкаВнутриData_Отклоняется_КромеДефолтной()
    {
        BackupPaths.ValidateBackupPath(
            Path.Combine(DataDir, "my-backups"), DataDir, BaseDir, [], null)
            .Should().NotBeNull();

        BackupPaths.ValidateBackupPath(
            Path.Combine(DataDir, "backups"), DataDir, BaseDir, [], null)
            .Should().BeNull();
    }

    [Fact]
    public void ПапкаПриложения_Отклоняется()
    {
        // Деплой публикует поверх неё
        BackupPaths.ValidateBackupPath(BaseDir, DataDir, BaseDir, [], null)
            .Should().NotBeNull();
    }

    [Fact]
    public void СоседняяПапкаСПохожимИменем_НеСчитаетсяВложенной()
    {
        // Сравнение по сегментам, а не по префиксу строки: «…/dataBackup» лежит
        // рядом с «…/data», а не внутри
        BackupPaths.ValidateBackupPath(
            Path.Combine(BaseDir, "dataBackup"), DataDir, BaseDir, [], null)
            .Should().BeNull();
    }

    [Fact]
    public void ОтносительныйПуть_Отклоняется()
    {
        BackupPaths.ValidateBackupPath("backups", DataDir, BaseDir, [], null)
            .Should().NotBeNull();
    }

    [Fact]
    public void ПапкаСекретов_ВнутриПриложения_Разрешена_ВнутриData_Нет()
    {
        // Дефолт секретов — подпапка каталога приложения: она переживает restore,
        // который уносит data целиком
        BackupPaths.ValidateSecretsPath(
            Path.Combine(BaseDir, "backups-secrets"), DataDir, BaseDir)
            .Should().BeNull();

        BackupPaths.ValidateSecretsPath(
            Path.Combine(DataDir, "backups-secrets"), DataDir, BaseDir)
            .Should().NotBeNull();
    }
}
