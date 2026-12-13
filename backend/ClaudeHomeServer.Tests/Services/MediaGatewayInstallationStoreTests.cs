using ClaudeHomeServer.Services.MediaGateway;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Реестр ключей инсталляции медиа-шлюза (К2), юнит-уровень: гонка выпусков, мгновенность
/// отзыва через кеш аутентификации, неизменяемость снимка.
/// </summary>
public class MediaGatewayInstallationStoreTests : IDisposable
{
    private readonly string _dir = Path.Combine(
        Path.GetTempPath(), "ccs_mgw_store_" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        if (Directory.Exists(_dir)) Directory.Delete(_dir, recursive: true);
    }

    [Fact]
    public void ДваОдновременныхВыпуска_НеТеряютЗапись()
    {
        var store = new InstallationStore(_dir);

        // Восемь параллельных выпусков: стор — единственный писатель файла,
        // запись под замком, ни один выпуск не должен перезаписать чужой
        var results = Enumerable.Range(0, 8)
            .AsParallel()
            .WithDegreeOfParallelism(8)
            .Select(_ => store.Issue("инсталляция"))
            .ToList();

        store.Snapshot().Count.Should().Be(8);
        results.Select(r => r.Key).Distinct().Should().HaveCount(8);

        // На диске — все восемь записей с разными хешами: перечитываем stor заново
        var reloaded = new InstallationStore(_dir);
        reloaded.Snapshot().Count.Should().Be(8);
        reloaded.Snapshot().Select(i => i.KeyHash).Distinct().Should().HaveCount(8);
    }

    [Fact]
    public void Отзыв_СразуДелаетКлючНегодным()
    {
        var store = new InstallationStore(_dir);
        var (installation, key) = store.Issue("стенд");

        // Ключ работает и ложится в кеш аутентификации
        store.Authenticate(key).Should().NotBeNull();

        store.Revoke(installation.Id).Should().BeTrue();

        // Кеш не переживает отзыв: следующий же запрос — null
        store.Authenticate(key).Should().BeNull();

        // Повторный отзыв идемпотентен, чужой id — false
        store.Revoke(installation.Id).Should().BeTrue();
        store.Revoke("нет-такой").Should().BeFalse();
    }

    // Снятие надгробия: удаляется только отозванная запись, удаление переживает
    // перечитывание стора (Save под тем же замком, что и остальные мутации)
    [Fact]
    public void Удаление_ТолькоОтозванныхИПереживаетПеречитывание()
    {
        var store = new InstallationStore(_dir);
        var (live, _) = store.Issue("живая");
        var (revoked, _) = store.Issue("отозванная");

        // Живую не удаляем: стор отказывает, запись на месте
        store.Delete(live.Id).Should().Be(InstallationStore.InstallationDeletion.NotRevoked);
        store.Find(live.Id).Should().NotBeNull();

        store.Revoke(revoked.Id).Should().BeTrue();
        store.Delete(revoked.Id).Should().Be(InstallationStore.InstallationDeletion.Deleted);
        store.Delete(revoked.Id).Should().Be(InstallationStore.InstallationDeletion.NotFound);
        store.Delete("нет-такой").Should().Be(InstallationStore.InstallationDeletion.NotFound);

        // На диске осталась только живая запись
        new InstallationStore(_dir).Snapshot().Select(i => i.Id).Should().Equal(live.Id);
    }

    [Fact]
    public void ЧужойИПустойКлюч_НеПроходят()
    {
        var store = new InstallationStore(_dir);
        store.Issue("стенд");

        store.Authenticate(null).Should().BeNull();
        store.Authenticate("").Should().BeNull();
        store.Authenticate("какой-то-чужой-ключ").Should().BeNull();
    }

    [Fact]
    public void Снимок_НеизменяемДляСтора()
    {
        var store = new InstallationStore(_dir);
        store.Issue("стенд");

        var snapshot = store.Snapshot();
        snapshot[0].Name = "перезаписано-наружу";

        // Копии записей — живым объектам стора имя не меняется
        store.Snapshot()[0].Name.Should().Be("стенд");
    }

    [Fact]
    public void ПустоеИмя_Отклоняется()
    {
        var store = new InstallationStore(_dir);

        var act = () => store.Issue("   ");
        act.Should().Throw<InvalidOperationException>();
    }

    [Fact]
    public void ПереборНовыхКлючей_НеРаститКешАутентификации()
    {
        var store = new InstallationStore(_dir);
        store.Issue("стенд");

        // Тысяча разных неизвестных ключей — как перебор по публичной ручке шлюза:
        // промахи в кеш не кладутся, словарь обязан остаться пустым
        for (var i = 0; i < 1000; i++)
            store.Authenticate("перебор-" + i).Should().BeNull();

        store.AuthCacheCountForTests.Should().Be(0);
    }

    [Fact]
    public void УспешныйКлюч_КешируетсяИПереиспользуется()
    {
        var store = new InstallationStore(_dir);
        var (_, key) = store.Issue("стенд");

        // Первый вызов кладёт попадание в кеш, повторные идут из кеша: словарь
        // не растёт, стор больше не сканируется, все проверки проходят
        for (var i = 0; i < 50; i++)
            store.Authenticate(key).Should().NotBeNull();

        store.AuthCacheCountForTests.Should().Be(1);
        store.AuthScanCountForTests.Should().Be(1);
    }

    private sealed class ManualTime : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 10, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan by) => _now += by;
    }

    [Fact]
    public void КешАутентификации_ИстекаетПоTtl_ИСканируетсяЗаново()
    {
        var time = new ManualTime();
        var store = new InstallationStore(_dir, time);
        var (_, key) = store.Issue("стенд");

        store.Authenticate(key).Should().NotBeNull();
        time.Advance(TimeSpan.FromSeconds(29));
        store.Authenticate(key).Should().NotBeNull();
        store.AuthScanCountForTests.Should().Be(1); // ещё из кеша

        time.Advance(TimeSpan.FromSeconds(2)); // 31 с — кеш истёк
        store.Authenticate(key).Should().NotBeNull();
        store.AuthScanCountForTests.Should().Be(2);
    }

    // Ключ старого формата (выдан до §Д2): в записи нет метки, KeyHash — SHA-256 всего
    // ключа. На бою так выдан ключ rr-selectel; фолбэк вторым сканом обязан его
    // аутентифицировать, иначе переход на метки молча отключил бы арендатора уже на проде.
    [Fact]
    public void СтарыйКлючБезМетки_АутентифицируетсяПоХешуВсегоКлюча()
    {
        Directory.CreateDirectory(_dir);
        const string oldKey = "b2xkLWZvcm1hdC1rZXkfcnItc2VsZWN0ZWw";
        File.WriteAllText(Path.Combine(_dir, InstallationStore.FileName), $$"""
            [
              {
                "id": "old-key-1",
                "name": "rr-selectel",
                "keyHash": "{{InstallationStore.HashKey(oldKey)}}",
                "createdAt": "2026-01-01T00:00:00+00:00",
                "limits": { "maxRequestsPerMinute": 300, "maxConcurrentRequests": 2 }
              }
            ]
            """);

        var store = new InstallationStore(_dir);

        var installation = store.Authenticate(oldKey);

        installation.Should().NotBeNull();
        installation!.Id.Should().Be("old-key-1");
        installation.Prefix.Should().BeNull();
    }

    // ── Типы моделей на ключ (§Д2) ─────────────────────────────────────────────

    [Fact]
    public void НоваяИнсталляция_РазрешаетТолькоИзображения()
    {
        var store = new InstallationStore(_dir);
        var (installation, _) = store.Issue("стенд");

        store.Find(installation.Id)!.Limits.AllowedKinds.Should().Equal(InstallationLimits.KindImage);
        installation.Limits.Allows(InstallationLimits.KindVideo).Should().BeFalse();
    }

    // Совместимость: запись media-gateway.json, снятая до §Д2, поля allowedKinds не несёт —
    // читается с умолчанием «только изображения», а не пустым набором (иначе старый ключ
    // молча перестал бы рисовать)
    [Fact]
    public void СтараяЗаписьБезТипов_ЧитаетсяСИзображениемПоУмолчанию()
    {
        Directory.CreateDirectory(_dir);
        File.WriteAllText(Path.Combine(_dir, InstallationStore.FileName), """
            [
              {
                "id": "old-1",
                "name": "старый стенд",
                "keyHash": "abc",
                "createdAt": "2026-01-01T00:00:00+00:00",
                "limits": { "maxRequestsPerMinute": 100, "maxConcurrentRequests": 2 }
              }
            ]
            """);

        var old = new InstallationStore(_dir).Snapshot().Single();

        old.Limits.AllowedKinds.Should().Equal(InstallationLimits.KindImage);
        old.Limits.Allows(InstallationLimits.KindImage).Should().BeTrue();
        old.Limits.Allows(InstallationLimits.KindVideo).Should().BeFalse();
        old.Limits.Allows(InstallationLimits.KindAudio).Should().BeFalse();
    }

    [Fact]
    public void Снимок_КопируетНаборТипов()
    {
        var store = new InstallationStore(_dir);
        store.Issue("стенд");

        // Мутация снимка не протекает в запись стора: список копируется
        store.Snapshot()[0].Limits.AllowedKinds.Add(InstallationLimits.KindVideo);
        store.Snapshot()[0].Limits.AllowedKinds.Should().Equal(InstallationLimits.KindImage);
    }

    [Fact]
    public void ПравкаТипов_ПереживаетПеречитываниеСтора()
    {
        var store = new InstallationStore(_dir);
        var (installation, _) = store.Issue("стенд");

        store.UpdateLimits(installation.Id, new InstallationLimits
        {
            MaxRequestsPerMinute = 42,
            MaxConcurrentRequests = 2,
            AllowedKinds = [InstallationLimits.KindImage, InstallationLimits.KindVideo],
        });

        var reloaded = new InstallationStore(_dir).Snapshot().Single();
        reloaded.Limits.MaxRequestsPerMinute.Should().Be(42);
        reloaded.Limits.AllowedKinds.Should().Equal(InstallationLimits.KindImage, InstallationLimits.KindVideo);
    }

    // allowedKinds: null в media-gateway.json — fail-closed: ни один тип не разрешён
    // (покрыт и Clone при загрузке, и Allows — проверяем итог через Allows)
    [Fact]
    public void ЯвныйNullВТипах_НеРазрешаетНиОдногоТипа()
    {
        Directory.CreateDirectory(_dir);
        File.WriteAllText(Path.Combine(_dir, InstallationStore.FileName), """
            [
              {
                "id": "nul-1",
                "name": "стенд",
                "keyHash": "abc",
                "createdAt": "2026-01-01T00:00:00+00:00",
                "limits": { "maxRequestsPerMinute": 100, "maxConcurrentRequests": 2, "allowedKinds": null }
              }
            ]
            """);

        var limits = new InstallationStore(_dir).Snapshot().Single().Limits;

        limits.Allows(InstallationLimits.KindImage).Should().BeFalse();
        limits.Allows(InstallationLimits.KindVideo).Should().BeFalse();
        limits.Allows(InstallationLimits.KindAudio).Should().BeFalse();
    }

    // Кеш аутентификации держит ссылку на живую запись, поэтому правка лимитов и отзыв видны
    // сразу без инвалидации; Authenticate при этом отдаёт копию (мутация результата кеш не портит)
    [Fact]
    public void ПравкаЛимитов_ВиднаСразуЧерезКеш()
    {
        var store = new InstallationStore(_dir);
        var (installation, key) = store.Issue("стенд");
        store.Authenticate(key)!.Limits.MaxRequestsPerMinute.Should().Be(InstallationLimits.DefaultMaxRequestsPerMinute);

        store.UpdateLimits(installation.Id, new InstallationLimits
        {
            MaxRequestsPerMinute = 7,
            MaxConcurrentRequests = 1,
            AllowedKinds = [InstallationLimits.KindImage],
        });

        store.Authenticate(key)!.Limits.MaxRequestsPerMinute.Should().Be(7);
    }
}
