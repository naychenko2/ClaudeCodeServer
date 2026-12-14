using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

public class FeatureFlagServiceTests : IDisposable
{
    private readonly string _tempDir;
    private readonly UserStore _users;
    private readonly FeatureFlagService _sut;
    private readonly string _userId;

    public FeatureFlagServiceTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "ff_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
        _users = CreateUserStore();
        // UserStore при пустом хранилище создаёт дефолтного admin — используем его
        _userId = _users.GetFirst()!.Id;
        _sut = new FeatureFlagService(_users);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private UserStore CreateUserStore() => new(
        new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DataPath"] = Path.Combine(_tempDir, "projects.json")
            }).Build(),
        new ClaudeHomeServer.Tests.Helpers.FakeHostEnvironment(),
        NullLogger<UserStore>.Instance);

    // --- GetEffective: дефолты ---

    [Fact]
    public void GetEffective_NoOverrides_ReturnsCatalogDefaults()
    {
        var effective = _sut.GetEffective(_userId);

        foreach (var def in FeatureFlagCatalog.All)
            effective[def.Key].Should().Be(def.Default, $"у флага '{def.Key}' нет override — ожидается дефолт каталога");
    }

    [Fact]
    public void GetEffective_UnknownUser_ReturnsCatalogDefaults()
    {
        var effective = _sut.GetEffective("no-such-user");

        foreach (var def in FeatureFlagCatalog.All)
            effective[def.Key].Should().Be(def.Default);
    }

    [Fact]
    public void GetEffective_ContainsAllCatalogKeys()
    {
        var effective = _sut.GetEffective(_userId);

        effective.Keys.Should().BeEquivalentTo(FeatureFlagCatalog.All.Select(f => f.Key));
    }

    // --- Override ---

    [Fact]
    public void SetFeatureFlag_Override_TakesPrecedenceOverDefault()
    {
        var def = FeatureFlagCatalog.All[0];

        _users.SetFeatureFlag(_userId, def.Key, !def.Default).Should().BeTrue();

        var effective = _sut.GetEffective(_userId);
        effective[def.Key].Should().Be(!def.Default, "override юзера важнее дефолта каталога");
        // Остальные флаги не затронуты
        foreach (var other in FeatureFlagCatalog.All.Skip(1))
            effective[other.Key].Should().Be(other.Default);
    }

    [Fact]
    public void SetFeatureFlag_Override_PersistsAcrossStoreInstances()
    {
        var def = FeatureFlagCatalog.All[0];
        _users.SetFeatureFlag(_userId, def.Key, !def.Default);

        // «Рестарт»: новый UserStore читает users.json с тем же DataPath
        var restartedService = new FeatureFlagService(CreateUserStore());

        restartedService.GetEffective(_userId)[def.Key].Should().Be(!def.Default);
    }

    [Fact]
    public void SetFeatureFlag_UnknownUser_ReturnsFalse()
    {
        _users.SetFeatureFlag("no-such-user", FeatureFlagKeys.WorkspaceDestructive, true).Should().BeFalse();
    }

    // --- Несуществующий ключ ---

    [Fact]
    public void CatalogExists_UnknownKey_ReturnsFalse()
    {
        // Контроллер отвергает PUT по несуществующему ключу именно через Exists
        FeatureFlagCatalog.Exists("no-such-flag").Should().BeFalse();
    }

    [Fact]
    public void CatalogExists_AllCatalogKeys_ReturnTrue()
    {
        foreach (var def in FeatureFlagCatalog.All)
            FeatureFlagCatalog.Exists(def.Key).Should().BeTrue();
    }

    [Fact]
    public void GetEffective_IgnoresOverrideForKeyMissingFromCatalog()
    {
        // UserStore хранит любой ключ, но GetEffective отдаёт только ключи каталога
        _users.SetFeatureFlag(_userId, "no-such-flag", true);

        var effective = _sut.GetEffective(_userId);

        effective.Should().NotContainKey("no-such-flag");
        effective.Keys.Should().BeEquivalentTo(FeatureFlagCatalog.All.Select(f => f.Key));
    }

    // Снятые из каталога флаги, чей ключ остался в data/users.json у людей:
    // composer-context-row — 2026-10-03, chat-subjects — 2026-10-10
    [Theory]
    [InlineData("composer-context-row")]
    [InlineData("chat-subjects")]
    public void ОверрайдСнятогоФлага_ВUsersJson_ПереживаетПерезагрузкуИНеЛомаетЧтение(string key)
    {
        _users.SetFeatureFlag(_userId, key, true);
        FeatureFlagCatalog.Exists(key).Should().BeFalse();

        var reloaded = new FeatureFlagService(CreateUserStore());
        var effective = reloaded.GetEffective(_userId);

        effective.Should().NotContainKey(key);
        effective.Keys.Should().BeEquivalentTo(FeatureFlagCatalog.All.Select(f => f.Key));
        reloaded.IsEnabled(_userId, key).Should().BeFalse("снятый ключ никого не включает");
    }

    [Fact]
    public void СнятыеФлаги_ОтсутствуютВКаталоге_ОстаютсяАктивные()
    {
        string[] removed =
        [
            "chat-context", "chat-branch", "visual-plan", "specialty-prompt-sections", "chat-auto-archive",
            "mcp-catalog", "project-map-hygiene", "image-editor", "local-projects", "local-media-default",
            "audio-editor", "midi-editor", "image-panel-v5", "video-editor", "media-format",
            "character-smart-photos", "character-face-swap", "local-model-stats", "turn-plan-feature-mode",
            "features-overview", "turn-auto-resume", "prompt-cache", "change-dossiers-recall", "notes-wiki-unified",
        ];
        foreach (var key in removed)
            FeatureFlagCatalog.Exists(key).Should().BeFalse($"флаг {key} снят и не должен возвращаться в каталог");

        FeatureFlagCatalog.All.Select(f => f.Key).Should().BeEquivalentTo(
            ["workspace-destructive", "spheres", "plugins-mvp", "plugins-build-yourself", "shared-projects", "llm-wiki", "child-mode", "mid-turn-steering",
                FeatureFlagKeys.FeatureWorkflowAutoConfirm, FeatureFlagKeys.AlternateHarnesses]);
    }

    // Mid-turn steering (разрез 19ca5ac6 п. 8): с 02.12.2026 включён по умолчанию (решение
    // владельца после live smoke); флаг оставлен ради per-user override — тот же механизм,
    // что у прочих флагов (IsEnabled читает GetEffective).
    [Fact]
    public void МидТёрнСтиринг_ВКаталоге_ДефолтВключён_ОверрайдВыключает()
    {
        var def = FeatureFlagCatalog.All.Should()
            .ContainSingle(f => f.Key == FeatureFlagKeys.MidTurnSteering)
            .Which;
        def.Default.Should().BeTrue("фича включена всем решением владельца после live smoke");
        def.Stage.Should().Be("dev");

        _sut.IsEnabled(_userId, FeatureFlagKeys.MidTurnSteering).Should().BeTrue("без override — дефолт каталога");
        _users.SetFeatureFlag(_userId, FeatureFlagKeys.MidTurnSteering, false).Should().BeTrue();
        _sut.IsEnabled(_userId, FeatureFlagKeys.MidTurnSteering).Should().BeFalse("override владельца важнее дефолта");
    }

    // Маршруты фич подтверждаются сами (разрез 6c51a42a): dark launch — меняет поведение создания
    // фичи, поэтому дефолт false; включает только per-user override владельца фичи.
    [Fact]
    public void АвтоПодтверждениеМаршрута_ВКаталоге_ДефолтЛожный_ОверрайдВключает()
    {
        var def = FeatureFlagCatalog.All.Should()
            .ContainSingle(f => f.Key == FeatureFlagKeys.FeatureWorkflowAutoConfirm)
            .Which;
        def.Default.Should().BeFalse("dark launch: поведение меняет создание фичи");
        def.Stage.Should().Be("dev");

        _sut.IsEnabled(_userId, FeatureFlagKeys.FeatureWorkflowAutoConfirm).Should().BeFalse("без override — дефолт каталога");
        _users.SetFeatureFlag(_userId, FeatureFlagKeys.FeatureWorkflowAutoConfirm, true).Should().BeTrue();
        _sut.IsEnabled(_userId, FeatureFlagKeys.FeatureWorkflowAutoConfirm).Should().BeTrue("override владельца важнее дефолта");
    }

    // --- GetDefinitions ---

    [Fact]
    public void GetDefinitions_ReturnsCatalog()
    {
        // Без реестра модулей definitions = статический каталог (модульные флаги добавляются динамически)
        _sut.GetDefinitions().Should().BeEquivalentTo(FeatureFlagCatalog.All);
    }
}
