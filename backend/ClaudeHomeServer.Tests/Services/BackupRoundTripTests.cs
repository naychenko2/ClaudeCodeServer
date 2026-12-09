using System.IO.Compression;
using System.Text.Json;
using ClaudeHomeServer.Services.Backup;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Файловая часть бэкапа: снимок → архив → восстановление на реальном каталоге во временной
// папке. Именно здесь живёт весь риск потери данных, и никакая проверка строковой логики
// его не ловит: важно, что именно попало в zip, что осталось после подмены каталога и что
// происходит, когда операция обрывается на середине.
[Trait("Category", "Slow")]
public class BackupRoundTripTests : IDisposable
{
    private readonly string _root = Path.Combine(
        Path.GetTempPath(), "ccs-roundtrip-" + Guid.NewGuid().ToString("N")[..8]);

    private string DataDir => Path.Combine(_root, "data");
    private string AppDir => Path.Combine(_root, "app");
    private string BackupDir => Path.Combine(_root, "archives");
    private string SecretsDir => Path.Combine(_root, "secrets");

    public BackupRoundTripTests()
    {
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(AppDir);
        SeedData();
    }

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { Directory.Delete(_root, recursive: true); } catch { /* временная папка */ }
        GC.SuppressFinalize(this);
    }

    private const string Users = """
        { "Version": 1, "users": [ { "Id": "u1", "Username": "admin", "Role": "admin" } ] }
        """;

    private void SeedData()
    {
        File.WriteAllText(Path.Combine(DataDir, "users.json"), Users);
        File.WriteAllText(Path.Combine(DataDir, "projects.json"), "[]");
        File.WriteAllText(Path.Combine(DataDir, "sessions.json"), "[]");
        // Стор задач из двух частей (T1, hot/cold): обе обязаны попасть в архив и вернуться
        File.WriteAllText(Path.Combine(DataDir, "tasks.json"), """[{"Id":"warm","Title":"горячая"}]""");
        File.WriteAllText(Path.Combine(DataDir, "tasks-cold.json"), """[{"Id":"old","Title":"холодная"}]""");
        // Планы провайдеров (data/provider-plans.json): обычный стор данных, датированный план
        // прежней формы — он обязан ездить в архиве и возвращаться, как задачи.
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"),
            """[{"kind":"provider","key":"deepseek","unit":"money","period":"month","nextPaymentDate":"2026-12-15","amount":20,"currency":"USD","limit":100}]""");
        // Секреты — их не должно быть в основном архиве, но они обязаны пережить restore
        File.WriteAllText(Path.Combine(DataDir, "jwt-secret.txt"), "секрет-инстанса");
        File.WriteAllText(Path.Combine(DataDir, "vapid-keys.json"), "{\"pub\":\"x\"}");
        // M7: секреты плагинов — per-owner архив; в основной (облачный) архив не едет.
        File.WriteAllText(Path.Combine(DataDir, "plugin-secrets.json"),
            """{ "owner-a": { "local-a/pkg": { "LINEAR_TOKEN": "секрет-плагина" } } }""");
        // Запись установки (шаг 3.3): в installed.json — имя + set + updatedAt, БЕЗ значения
        // (значение — в plugin-secrets.json). installed.json в основной архив едет, поэтому
        // значение секрета в нём не должно просочиться.
        var pluginsOwner = Path.Combine(DataDir, "plugins", "owner-a");
        Directory.CreateDirectory(pluginsOwner);
        File.WriteAllText(Path.Combine(pluginsOwner, "installed.json"),
            """[{"id":"local-a/pkg","version":"1.0.0","sha256":"abc","requested":["secret:LINEAR_TOKEN"],"granted":["secret:LINEAR_TOKEN"],"enabled":true,"source":"draft:pkg","secrets":[{"name":"LINEAR_TOKEN","set":true,"updatedAt":"2026-10-18T00:00:00Z"}]}]""");
        // Транскрипт стороннего провайдера — единственный источник --resume для таких чатов
        var transcripts = Path.Combine(DataDir, "claude-profiles", "glm", "projects", "C--repo");
        Directory.CreateDirectory(transcripts);
        File.WriteAllText(Path.Combine(transcripts, "abc.jsonl"), "{}");
        // Креденшалы и plugins в облачный архив уезжать не должны
        File.WriteAllText(Path.Combine(DataDir, "claude-profiles", "glm", ".credentials.json"), "токен");
        Directory.CreateDirectory(Path.Combine(DataDir, "claude-profiles", "glm", "plugins"));
        File.WriteAllText(Path.Combine(DataDir, "claude-profiles", "glm", "plugins", "p.md"), "плагин");
    }

    private BackupContext Context() => BackupContext.FromConfiguration(
        new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(DataDir, "projects.json"),
            ["Backup:Path"] = BackupDir,
            ["Backup:SecretsPath"] = SecretsDir,
            // Контейнера песочницы в тестах нет — docker дёргать незачем
            ["Sandbox:ContainerName"] = "",
        }).Build());

    private static List<string> EntriesOf(string archive)
    {
        using var zip = ZipFile.OpenRead(archive);
        return zip.Entries.Select(e => e.FullName).ToList();
    }

    // --- Снимок ---

    [Fact]
    public void Снимок_ДваждыПодряд_СReadOnlyФайлом_ОбаУспешны_StagingЗачищен()
    {
        // Прод 25.07: git-объекты Forgejo помечены read-only, копия наследовала атрибут —
        // зачистка staging молча падала, а следующий бэкап валился «Access denied»
        // на собственном мусоре и стопорил деплой
        var objects = Path.Combine(DataDir, "forgejo", "git", "repositories", "u", "r.git", "objects", "00");
        Directory.CreateDirectory(objects);
        var obj = Path.Combine(objects, "abc123");
        File.WriteAllText(obj, "объект");
        File.SetAttributes(obj, FileAttributes.ReadOnly);

        try
        {
            var first = BackupCore.Snapshot(Context());
            first.Ok.Should().BeTrue(first.Error);
            Directory.Exists(Path.Combine(DataDir, BackupPaths.StagingDirName))
                .Should().BeFalse("staging обязан зачищаться и с read-only копиями");

            var second = BackupCore.Snapshot(Context());
            second.Ok.Should().BeTrue(second.Error);
        }
        finally
        {
            File.SetAttributes(obj, FileAttributes.Normal); // иначе Dispose не удалит папку
        }
    }

    [Fact]
    public void Снимок_СобираетАрхивСМанифестомИСекретамиОтдельно()
    {
        var result = BackupCore.Snapshot(Context());

        result.Ok.Should().BeTrue(result.Error);
        var entries = EntriesOf(result.ArchivePath!);

        entries.Should().Contain("users.json");
        entries.Should().Contain("manifest.json");
        // Транскрипты профилей нужны для --resume и восстанавливаются только отсюда
        entries.Should().Contain(e => e.Contains("claude-profiles/glm/projects/"));
        // Стор задач — обе части (T1): hot и cold-архив дают один корпус, в снимке обязаны быть обе
        entries.Should().Contain("tasks.json");
        entries.Should().Contain("tasks-cold.json");

        // Основной архив уезжает в облачную папку — ни креденшалов, ни секретов в нём.
        // Синканные plugins профиля CLI (claude-profiles/**/plugins) — за бортом; data/plugins/
        // (установки владельца, шаг 3.3) — в архив едет (installed.json без значений секретов).
        entries.Should().NotContain(e => e.Contains(".credentials.json"));
        entries.Should().NotContain(e => e.StartsWith("claude-profiles/") && e.Contains("/plugins/"));
        entries.Should().NotContain("jwt-secret.txt");
        entries.Should().NotContain("vapid-keys.json");

        var secrets = Directory.GetFiles(SecretsDir, "*.zip").Should().ContainSingle().Subject;
        EntriesOf(secrets).Should().Contain("data/jwt-secret.txt");
    }

    // M7: файл секретов плагинов (plugin-secrets.json) — в основной (облачный) архив не
    // уезжает открытым, только в зашифрованный архив секретов; значение секрета не
    // просачивается ни в один файл основного архива (в т.ч. installed.json).
    // Мутация: вернём значение секрета в installed.json → тест красный.
    [Fact]
    public void BackupRoundTrip_СекретыНеУтеклиВАрхив()
    {
        var result = BackupCore.Snapshot(Context());
        result.Ok.Should().BeTrue(result.Error);

        var main = EntriesOf(result.ArchivePath!);
        main.Should().NotContain("plugin-secrets.json",
            "plugin-secrets.json не в основном (облачном) архиве (M7)");

        // Значение секрета плагина не должно попасть ни в один файл основного архива.
        using (var zip = ZipFile.OpenRead(result.ArchivePath!))
        {
            foreach (var entry in zip.Entries)
            {
                if (string.IsNullOrEmpty(entry.FullName) || entry.FullName.EndsWith('/')) continue;
                using var stream = entry.Open();
                using var reader = new StreamReader(stream);
                reader.ReadToEnd().Should().NotContain("секрет-плагина",
                    $"значение секрета плагина не в основном архиве (M7): {entry.FullName}");
            }
        }

        // plugin-secrets.json — в зашифрованном архиве секретов.
        var secrets = Directory.GetFiles(SecretsDir, "*.zip").Should().ContainSingle().Subject;
        EntriesOf(secrets).Should().Contain("data/plugin-secrets.json",
            "plugin-secrets.json — в зашифрованном архиве секретов (M7)");

        // installed.json (в основном архиве) — метаданные секрета (name/set/updatedAt, шаг 3.3),
        // но НЕ значение: M7 держит значение в plugin-secrets.json, а не в installed.json.
        main.Should().Contain("plugins/owner-a/installed.json",
            "installed.json — в основном архиве (метаданные установки)");
        using (var zip = ZipFile.OpenRead(result.ArchivePath!))
        {
            var entry = zip.GetEntry("plugins/owner-a/installed.json")!;
            using var stream = entry.Open();
            using var reader = new StreamReader(stream);
            var installed = reader.ReadToEnd();
            installed.Should().Contain("LINEAR_TOKEN", "имя секрета в installed.json");
            installed.Should().Contain("updatedAt", "время изменения секрета в installed.json (шаг 3.3)");
            installed.Should().NotContain("секрет-плагина", "значение секрета НЕ в installed.json (M7)");
        }
    }

    [Fact]
    public void Снимок_УдаляетОсиротевшиеЧастиАрхивов()
    {
        // Крах процесса между CreateFromDirectory и Move оставлял *.zip.part навсегда:
        // свой part снапшот убирает, чужие лежали вечно (прод: файлы от 26.07 до 11.08)
        var orphanArchive = Path.Combine(BackupDir, "ccs-deadbeef-20260726-030000.zip.part");
        var orphanSecret = Path.Combine(SecretsDir, "ccs-secrets-20260726-030000.zip.part");
        Directory.CreateDirectory(BackupDir);
        Directory.CreateDirectory(SecretsDir);
        File.WriteAllText(orphanArchive, "обрывок");
        File.WriteAllText(orphanSecret, "обрывок");

        var result = BackupCore.Snapshot(Context());

        result.Ok.Should().BeTrue(result.Error);
        File.Exists(orphanArchive).Should().BeFalse("осиротевший .part основного архива обязан уходить при старте снапшота");
        File.Exists(orphanSecret).Should().BeFalse("осиротевший .part архива секретов тоже");
    }

    [Fact]
    public void Снимок_МатериализуетОтпечатокИнстанса()
    {
        // До первого снимка файла нет — иначе ветка «усыновить id из архива»
        // при восстановлении на чистой машине стала бы недостижимой
        InstanceIdentity.TryRead(DataDir).Should().BeNull();

        var result = BackupCore.Snapshot(Context());

        result.Manifest!.InstanceId.Should().NotBeEmpty();
        InstanceIdentity.TryRead(DataDir).Should().Be(result.Manifest.InstanceId);
    }

    // --- Восстановление ---

    [Fact]
    public void Восстановление_ВозвращаетДанныеИСохраняетПрежниеРядом()
    {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        File.WriteAllText(Path.Combine(DataDir, "sessions.json"), """[{"Id":"после-снимка"}]""");
        File.WriteAllText(Path.Combine(DataDir, "tasks-cold.json"), """[{"Id":"после-снимка","Title":"холодная после снимка"}]""");

        var result = BackupRestore.Restore(Context(), archive, null, force: false);

        result.Ok.Should().BeTrue(result.Error);
        File.ReadAllText(Path.Combine(DataDir, "sessions.json")).Should().Be("[]");
        // Обе части стора задач вернулись снимком — cold не потерялся при откате (T1)
        File.ReadAllText(Path.Combine(DataDir, "tasks.json")).Should().Contain("warm");
        File.ReadAllText(Path.Combine(DataDir, "tasks-cold.json")).Should().Contain("old");
        Directory.Exists(result.MovedDataTo).Should().BeTrue();
        // Прежнее состояние осталось рядом — путь назад, если откатились не туда
        File.ReadAllText(Path.Combine(result.MovedDataTo!, "sessions.json"))
            .Should().Contain("после-снимка");
        File.ReadAllText(Path.Combine(result.MovedDataTo!, "tasks-cold.json"))
            .Should().Contain("после-снимка");
    }

    // Планы и модели оплаты (фича ba1509e6, шаг Б3): оба файла — обычные данные data/, они
    // едут в обычный архив и возвращаются им же. Новый формат (план без даты и периода +
    // закрытые периоды прежнего цикла) читается без потерь.
    [Fact]
    public void СнимокИВосстановление_ФайлыПлановИМоделейОплатыВозвращаются() {
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"), """
            [{"kind":"provider","key":"deepseek","unit":"money","period":null,
              "nextPaymentDate":null,"amount":0,"limit":100,"limitStartDate":"2026-12-01",
              "closedPeriods":[{"start":"2026-11-15","end":"2026-12-15","unit":"money",
                                "limit":100,"amount":20,"measuredSpend":12.5,"verdictAtClose":"ok"}]}]
            """);
        File.WriteAllText(Path.Combine(DataDir, "provider-billing.json"),
            """[{"key":"deepseek","model":"usage","updatedAt":"2026-12-03T10:00:00Z"}]""");

        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        var entries = EntriesOf(archive);
        entries.Should().Contain("provider-plans.json", "планы — обычный стор данных");
        entries.Should().Contain("provider-billing.json", "модели оплаты — обычный стор данных");

        // Данные после снимка меняются: вернуть обязан снимок, а не текущее состояние.
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"), "[]");
        File.Delete(Path.Combine(DataDir, "provider-billing.json"));

        var result = BackupRestore.Restore(Context(), archive, null, force: false);
        result.Ok.Should().BeTrue(result.Error);

        var plans = File.ReadAllText(Path.Combine(DataDir, "provider-plans.json"));
        plans.Should().Contain("\"limitStartDate\"", "план режима расхода вернулся без даты и периода");
        plans.Should().Contain("measuredSpend", "закрытые периоды — строки истории, они тоже возвращаются");
        File.ReadAllText(Path.Combine(DataDir, "provider-billing.json")).Should().Contain("\"usage\"");
    }

    // Фиксатор фичи «Оплата по аккаунту» (эпик 0aa4777c, Ш0): ключи аккаунтов («glm» —
    // основной, «glm#2» — дополнительный) едут в архиве как обычные данные и возвращаются
    // без потерь. Формат сторов не меняется — BackupSchema.Version поднимают только ломающие
    // изменения (последний — 12: удаление легаси-полей стадии/волн сессий, C1c), миграции нет.
    [Fact]
    public void СнимокИВосстановление_КлючиАккаунтовGlmIGlmРешёт2ВозвращаютсяБезПотерь() {
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"), """
            [{"kind":"provider","key":"glm","unit":"money","period":"month","nextPaymentDate":"2026-12-15",
              "amount":20,"currency":"USD","limit":100,"updatedAt":"2026-12-01T12:00:00Z"},
             {"kind":"provider","key":"glm#2","unit":"money","period":"month","nextPaymentDate":"2026-12-20",
              "amount":30,"currency":"USD","limit":200,"updatedAt":"2026-12-02T12:00:00Z"}]
            """);
        File.WriteAllText(Path.Combine(DataDir, "provider-billing.json"), """
            [{"key":"glm","model":"subscription","updatedAt":"2026-12-01T12:00:00Z"},
             {"key":"glm#2","model":"usage","updatedAt":"2026-12-02T12:00:00Z"}]
            """);

        var archive = BackupCore.Snapshot(Context()).ArchivePath!;

        // Данные после снимка меняются: вернуть обязан снимок, а не текущее состояние.
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"), "[]");
        File.WriteAllText(Path.Combine(DataDir, "provider-billing.json"), "[]");

        var result = BackupRestore.Restore(Context(), archive, null, force: false);
        result.Ok.Should().BeTrue(result.Error);

        using var plansDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(DataDir, "provider-plans.json")));
        var plans = plansDoc.RootElement.EnumerateArray()
            .ToDictionary(p => p.GetProperty("key").GetString()!, p => p);
        plans.Should().ContainKeys("glm", "glm#2"); // оба ключа аккаунта на месте
        plans["glm"].GetProperty("amount").GetDouble().Should().Be(20);
        plans["glm#2"].GetProperty("amount").GetDouble().Should().Be(30);
        plans["glm#2"].GetProperty("nextPaymentDate").GetString().Should().Be("2026-12-20");

        using var billingDoc = JsonDocument.Parse(File.ReadAllText(Path.Combine(DataDir, "provider-billing.json")));
        var billing = billingDoc.RootElement.EnumerateArray()
            .ToDictionary(b => b.GetProperty("key").GetString()!, b => b);
        billing.Should().ContainKeys("glm", "glm#2");
        billing["glm"].GetProperty("model").GetString().Should().Be("subscription");
        billing["glm#2"].GetProperty("model").GetString().Should().Be("usage");

        // Миграции данных нет: формат сторов тот же, версию поднимают только ломающие изменения.
        BackupSchema.Version.Should().BeGreaterThanOrEqualTo(11,
            "ключи аккаунтов — аддитивное значение, формат файлов тот же");
    }

    // Возврат к предволновому снимку: правки, сделанные после включения новой волны, в
    // восстановленные данные не переносятся (в макете — «Перед включением сделайте резервную
    // копию. При возврате к прежней версии новые настройки и правки планов не перенесутся»).
    // Конвертера новой формы в прежнюю нет: поздние правки остаются только в data.old.
    [Fact]
    public void Восстановление_ПредволновогоСнимка_НеПереноситПоздниеПравкиПланов() {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;

        // «После включения»: план режима расхода и запись модели оплаты.
        File.WriteAllText(Path.Combine(DataDir, "provider-plans.json"), """
            [{"kind":"provider","key":"deepseek","unit":"money","period":null,
              "nextPaymentDate":null,"amount":0,"limit":100,"limitStartDate":"2026-12-01"}]
            """);
        File.WriteAllText(Path.Combine(DataDir, "provider-billing.json"),
            """[{"key":"deepseek","model":"usage","updatedAt":"2026-12-03T10:00:00Z"}]""");

        var result = BackupRestore.Restore(Context(), archive, null, force: false);
        result.Ok.Should().BeTrue(result.Error);

        var restored = File.ReadAllText(Path.Combine(DataDir, "provider-plans.json"));
        restored.Should().Contain("2026-12-15", "вернулся предволновой датированный план");
        restored.Should().NotContain("limitStartDate", "поздняя правка плана не перенеслась");
        File.Exists(Path.Combine(DataDir, "provider-billing.json")).Should().BeFalse(
            "поздней настройки в снимке не было — в восстановленные данные она не входит");

        // И она не потеряна: прежнее состояние лежит рядом — путь назад, если откат не туда.
        File.ReadAllText(Path.Combine(result.MovedDataTo!, "provider-plans.json")).Should().Contain("limitStartDate");
        File.ReadAllText(Path.Combine(result.MovedDataTo!, "provider-billing.json")).Should().Contain("\"usage\"");
    }

    [Fact]
    public void Восстановление_СохраняетТекущиеСекреты()
    {
        // Секретов в архиве нет, а каталог заменяется целиком: без переноса обычный откат
        // втихую разлогинил бы всех (новый jwt-secret) и убил push-подписки (новые VAPID)
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        File.WriteAllText(Path.Combine(DataDir, "jwt-secret.txt"), "секрет-после-снимка");

        BackupRestore.Restore(Context(), archive, null, force: false).Ok.Should().BeTrue();

        File.Exists(Path.Combine(DataDir, "jwt-secret.txt")).Should().BeTrue();
        File.ReadAllText(Path.Combine(DataDir, "jwt-secret.txt")).Should().Be("секрет-после-снимка");
        File.Exists(Path.Combine(DataDir, "vapid-keys.json")).Should().BeTrue();
    }

    [Fact]
    public void Восстановление_СтавитМеткуДляПересборкиБазЗнаний()
    {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;

        BackupRestore.Restore(Context(), archive, null, force: false).Ok.Should().BeTrue();

        File.Exists(Path.Combine(DataDir, BackupPaths.PostRestoreMarker)).Should().BeTrue();
    }

    [Fact]
    public void Восстановление_НаЧистойМашине_УсыновляетОтпечатокБезForce()
    {
        // Штатный disaster recovery: диск умер, деплой свежий, data пустая.
        // Требовать здесь --force нельзя — это тот же флаг, что и у опасного
        // восстановления чужого архива, и разница между случаями потерялась бы.
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        var originalId = InstanceIdentity.TryRead(DataDir)!;
        Directory.Delete(DataDir, recursive: true);
        Directory.CreateDirectory(DataDir);

        var result = BackupRestore.Restore(Context(), archive, null, force: false);

        result.Ok.Should().BeTrue(result.Error);
        InstanceIdentity.TryRead(DataDir).Should().Be(originalId);
    }

    [Fact]
    public void Восстановление_ЧужогоАрхива_ОтклоняетсяБезForce()
    {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        InstanceIdentity.Adopt(DataDir, "ffffffffffffffffffffffffffffffff");

        var refused = BackupRestore.Restore(Context(), archive, null, force: false);
        refused.Ok.Should().BeFalse();
        refused.Error.Should().Contain("другим инстансом");

        BackupRestore.Restore(Context(), archive, null, force: true).Ok.Should().BeTrue();
    }

    [Fact]
    public void Восстановление_БитогоАрхива_ОтклоняетсяИНеТрогаетДанные()
    {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;
        // Правим содержимое внутри архива — контрольная сумма в манифесте перестаёт сходиться
        using (var zip = ZipFile.Open(archive, ZipArchiveMode.Update))
        {
            var entry = zip.GetEntry("users.json")!;
            using var stream = entry.Open();
            stream.SetLength(0);
            using var writer = new StreamWriter(stream);
            writer.Write("""{ "Version": 1, "users": [] }""");
        }

        var result = BackupRestore.Restore(Context(), archive, null, force: false);

        result.Ok.Should().BeFalse();
        // Каталог не сдвинут: все отказы происходят до подмены
        File.ReadAllText(Path.Combine(DataDir, "users.json")).Should().Contain("admin");
        Directory.GetDirectories(_root, "data.old-*").Should().BeEmpty();
    }

    [Fact]
    public void Восстановление_НеРотируетАрхивы()
    {
        // Страховочный снимок перед восстановлением не должен запускать чистку: пересчёт
        // корзин мог бы выкинуть из окна ровно тот архив, который сейчас восстанавливают
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;

        BackupRestore.Restore(Context(), archive, null, force: false).Ok.Should().BeTrue();

        File.Exists(archive).Should().BeTrue();
    }

    [Fact]
    public void Восстановление_ПодЖивымСервером_Отклоняется()
    {
        var archive = BackupCore.Snapshot(Context()).ArchivePath!;

        // Мьютекс принадлежит ПОТОКУ и реентерабелен, поэтому «сервер» держим из
        // отдельного потока — так же, как в бою его держит отдельный процесс сервера,
        // а восстановление идёт из своего (exe --restore)
        var acquired = new ManualResetEventSlim();
        var release = new ManualResetEventSlim();
        var holder = new Thread(() =>
        {
            using var serverLock = InstanceLock.TryAcquireInstance(DataDir);
            acquired.Set();
            release.Wait(TimeSpan.FromSeconds(10));
            try { serverLock?.ReleaseMutex(); } catch { /* отпускаем best-effort */ }
        });
        holder.Start();
        acquired.Wait(TimeSpan.FromSeconds(5)).Should().BeTrue();

        try
        {
            var result = BackupRestore.Restore(Context(), archive, null, force: false);

            result.Ok.Should().BeFalse();
            result.Error.Should().Contain("Сервер запущен");
            // Каталог не тронут — отказ случился до подмены
            Directory.GetDirectories(_root, "data.old-*").Should().BeEmpty();
        }
        finally
        {
            release.Set();
            holder.Join(TimeSpan.FromSeconds(5));
        }
    }

    [Fact]
    public void ЗаброшенныйМьютекс_НеЛоматСледующуюПроверку()
    {
        // Трей гасит сервер через Kill — мьютекс инстанса остаётся заброшенным ВСЕГДА,
        // и раньше на этом падало любое восстановление из меню трея
        var thread = new Thread(() => InstanceLock.TryAcquireInstance(DataDir));
        thread.Start();
        thread.Join();

        // Thread.Join не гарантирует, что ОС уже пометила именованный мьютекс
        // заброшенным — под нагрузкой между завершением потока и AbandonedMutexException
        // есть окно, и мгновенный ассерт флакал. Опрос с дедлайном вместо него.
        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (InstanceLock.IsServerRunning(DataDir) && DateTime.UtcNow < deadline)
            Thread.Sleep(50);

        InstanceLock.IsServerRunning(DataDir).Should().BeFalse();
        InstanceLock.IsServerRunning(DataDir).Should().BeFalse();
    }
}
