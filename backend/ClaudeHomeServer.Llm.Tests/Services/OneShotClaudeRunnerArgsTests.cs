using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;

namespace ClaudeHomeServer.Tests.Services;

// Состав аргументов one-shot запуска claude. Проверяем через BuildArgs, а не через реальный
// запуск: подменить процесс нечем (IProcessLauncher отдает живой Process). Флаги при этом
// критичны — CLI валидирует аргументы и падает с кодом 1 на незнакомом, роняя разом все
// фоновые задачи (так однажды лег весь one-shot из-за мертвого MultiEdit в deny-правилах).
public class OneShotClaudeRunnerArgsTests
{
    // Именованные аргументы обязательны: safeMode и persistSessions — соседние bool,
    // и позиционный вызов оставил бы тесты зелеными при перестановке параметров в проде
    private static List<string> Build(bool persistSessions = false, bool safeMode = true,
        string? model = null, string? effort = null) =>
        OneShotClaudeRunner.BuildArgs([], safeMode: safeMode,
            persistSessions: persistSessions, model: model, effort: effort);

    [Fact]
    public void ПоУмолчанию_ТранскриптНеПишется()
    {
        Build().Should().Contain("--no-session-persistence");
    }

    [Fact]
    public void Рубильник_ВозвращаетЗаписьТранскрипта()
    {
        Build(persistSessions: true).Should().NotContain("--no-session-persistence");
    }

    [Fact]
    public void ВПесочнице_ФлагСтоит_АSafeModeНет()
    {
        // safe-mode — только local (в образе песочницы CLI может быть старее 2.1.169),
        // а запись транскрипта отключаем в обеих средах
        var args = Build(safeMode: false);

        args.Should().Contain("--no-session-persistence");
        args.Should().NotContain("--safe-mode");
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void MCPСерверыОтсечены_ВОбеихСредах(bool safeMode)
    {
        // В песочнице safe-mode нет, и без strict-режима CLI подхватил бы MCP-серверы
        // пользователя из домашней папки песочницы (например, personas, если окажется в
        // user-конфиге, — это дало бы рекурсию persona_ask)
        var args = Build(safeMode: safeMode);

        args.Should().Contain("--strict-mcp-config");
        args.Should().NotContain("--mcp-config");
    }

    [Fact]
    public void PrintРежим_Обязателен()
    {
        // --no-session-persistence работает только вместе с --print
        Build().Should().Contain("--print");
    }

    [Fact]
    public void РежимПрав_ВсегдаDefault()
    {
        // CLI ≥ 2.1.2xx при -p на сторонних провайдерах (env-оверрайд) без явного режима
        // стартует в auto mode (авто-одобрение); one-shot — чистая генерация, режиму
        // «default» это соответствует. Флаг постоянный (не зависит от хода/модели),
        // входит в сигнатуру запуска детерминированно.
        Build().Should().ContainInOrder("--permission-mode", "default");
    }

    [Fact]
    public void ФорматВывода_ВсегдаJson()
    {
        // Аналитике расхода нужен usage каждого вызова, а его отдает только json-ответ
        Build().Should().ContainInOrder("--output-format", "json");
        Build().Should().NotContain("text");
    }

    [Fact]
    public void МодельИУсилие_ПередаютсяКогдаЗаданы()
    {
        var args = Build(model: "deepseek-chat", effort: "high");

        args.Should().ContainInOrder("--model", "deepseek-chat");
        args.Should().ContainInOrder("--effort", "high");
    }

    [Fact]
    public void БезМоделиИУсилия_ФлаговНет()
    {
        var args = Build();

        args.Should().NotContain("--model");
        args.Should().NotContain("--effort");
    }

    [Theory]
    // Формулировки разных версий CLI и локалей — на любой из них нужна авто-деградация,
    // иначе на старом CLI в образе песочницы молча лягут ВСЕ фоновые задачи
    [InlineData("error: unknown option '--no-session-persistence'")]
    [InlineData("Unrecognized argument: --no-session-persistence")]
    [InlineData("Unexpected flag --no-session-persistence")]
    [InlineData("Аргумент --no-session-persistence не поддерживается")]
    public void ОтказИзЗаНашегоФлага_Распознается(string detail)
    {
        OneShotClaudeRunner.LooksLikeUnknownSessionFlag(detail).Should().BeTrue();
    }

    [Theory]
    // Чужие отказы деградацию запускать не должны: снятие флага их не вылечит,
    // а лишний повторный запуск удвоит и задержку, и расход токенов
    [InlineData("Failed to authenticate: OAuth session expired and could not be refreshed")]
    [InlineData("error: unknown option '--safe-mode'")]
    [InlineData("Error: Invalid tool name in disallowedTools: MultiEdit")]
    [InlineData("")]
    public void ЧужойОтказ_ДеградациюНеЗапускает(string detail)
    {
        OneShotClaudeRunner.LooksLikeUnknownSessionFlag(detail).Should().BeFalse();
    }

    [Fact]
    public void ИнструментыВыключены()
    {
        var args = Build();

        args.Should().Contain("--disallowedTools");
        args[args.IndexOf("--disallowedTools") + 1].Should().Contain("Bash").And.Contain("Write");
    }

    // --- Подстановка «модели по умолчанию» (этап шлюза на границе запуска CLI) ---

    private static (OneShotClaudeRunner Runner, ClaudeHomeServer.Services.AppSettingsService Settings, UserStore Users, string TempDir) MkRunner()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "oneshot_dm_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
        });
        var settings = new ClaudeHomeServer.Services.AppSettingsService(config);
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var userTiers = new UserModelTierResolver(users, settings);
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config),
            TestLauncherFactory.Instance, config, spend: null, appSettings: settings, userTiers: userTiers);
        return (runner, settings, users, tempDir);
    }

    [Fact]
    public void БезМодели_ПодставляетсяСреднийСлот()
    {
        // Генеричный one-shot без контекста места идёт на слот «средняя»
        var (runner, settings, _, _) = MkRunner();
        settings.Save(new ClaudeHomeServer.Models.AppSettings { ModelTierMedium = "glm-5.2" });

        runner.ResolveModel(null).Should().Be("glm-5.2");
    }

    [Fact]
    public void ЯвнаяМодель_СлотИгнорирует()
    {
        var (runner, settings, _, _) = MkRunner();
        settings.Save(new ClaudeHomeServer.Models.AppSettings { ModelTierMedium = "glm-5.2" });

        runner.ResolveModel("haiku").Should().Be("haiku");
    }

    [Fact]
    public void СлотПуст_ВызовИдётБезМодели()
    {
        var (runner, _, _, _) = MkRunner();

        runner.ResolveModel(null).Should().BeNull();
    }

    [Fact]
    public void БезМодели_СOwnerId_ПодставляетсяЛичныйСреднийСлот()
    {
        var (runner, settings, users, _) = MkRunner();
        settings.Save(new ClaudeHomeServer.Models.AppSettings { ModelTierMedium = "glm-5.2" });
        var user = users.Add("u1", "password123", "user");
        users.SetModelTiers(user.Id, null, "user-haiku", null);

        runner.ResolveModel(null, user.Id).Should().Be("user-haiku");
    }

    [Fact]
    public void ЯвнаяМодель_СOwnerId_ИгнорируетЛичныйСлот()
    {
        var (runner, settings, users, _) = MkRunner();
        settings.Save(new ClaudeHomeServer.Models.AppSettings { ModelTierMedium = "glm-5.2" });
        var user = users.Add("u1", "password123", "user");
        users.SetModelTiers(user.Id, null, "user-haiku", null);

        runner.ResolveModel("sonnet", user.Id).Should().Be("sonnet");
    }

    // --- Маркер (preset:/tier:) не доходит до CLI: разворачивается в конкретную модель ---
    // Прод 05–06.12: ночь-судья вики легла на preset-маркере из слота «средняя» владельца —
    // шаг 1 маршрута упал, подстановка слота отправила в CLI строку "preset:…", CLI ответил
    // unrecognized_model. Сторож: маркер на пути подстановки обязан развернуться.

    // Раннер с точкой разворота маркеров (как DI прода): слоты, пресеты, ModelAssignmentResolver.
    private static (OneShotClaudeRunner Runner, UserStore Users, SpecialtySettingsStore Specialty) MkRunnerWithPresets()
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "oneshot_marker_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        var config = TestConfig.Build(new Dictionary<string, string?>
        {
            ["DataPath"] = Path.Combine(tempDir, "projects.json"),
        });
        var settings = new ClaudeHomeServer.Services.AppSettingsService(config);
        var users = new UserStore(config, new FakeHostEnvironment(), NullLogger<UserStore>.Instance);
        var userTiers = new UserModelTierResolver(users, settings);
        var specialty = new SpecialtySettingsStore(config, users, NullLogger<SpecialtySettingsStore>.Instance);
        var assignment = new ModelAssignmentResolver(settings, userTiers: userTiers, specialty: specialty);
        var runner = new OneShotClaudeRunner(new LlmProviderRegistry(config),
            TestLauncherFactory.Instance, config, spend: null, appSettings: settings, userTiers: userTiers,
            assignment: assignment);
        return (runner, users, specialty);
    }

    private static ModelRoutePreset Preset(string id, params string[] steps) => new()
    {
        Id = id,
        Name = "P" + id,
        Steps = steps.ToList(),
    };

    [Fact]
    public void СлотПресет_РазворачиваетсяВМодельПервогоШага()
    {
        // Сценарий ночи 05–06.12: слот «средняя» владельца = preset-маркер, подстановка без
        // разворота уводила маркер в CLI как имя модели
        var (runner, users, specialty) = MkRunnerWithPresets();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Presets = { Preset("p1", "glm-5.2", "deepseek") },
        });
        var user = users.Add("u1", "password123", "user");
        users.SetModelTiers(user.Id, null, "preset:p1", null);

        runner.ResolveModel(null, user.Id).Should().Be("glm-5.2");
    }

    [Fact]
    public void ЯвныйМаркерПресета_РазворачиваетсяВМодель()
    {
        // Маркер, пришедший от вызывающего (маршрут-пресет с вложенным preset-шагом),
        // тоже обязан развернуться — в CLI не уходит ни preset:, ни tier:
        var (runner, _, specialty) = MkRunnerWithPresets();
        specialty.SetGlobal(new SpecialtySettingsLayer
        {
            Presets = { Preset("p1", "glm-5.2", "deepseek") },
        });

        runner.ResolveModel("preset:p1").Should().Be("glm-5.2");
    }

    [Fact]
    public void СлотTier_РазворачиваетсяПоСлотуВладельца()
    {
        var (runner, users, _) = MkRunnerWithPresets();
        var user = users.Add("u1", "password123", "user");
        users.SetModelTiers(user.Id, "strong-model", "tier:strong", null);

        runner.ResolveModel(null, user.Id).Should().Be("strong-model");
    }

    [Fact]
    public void БитаяСсылкаПресета_ДефолтCLIАНеПадение()
    {
        // Битая ссылка (пресет удалён) — fail-open вниз (ADR-007 §3): дефолт CLI, не падение хода
        var (runner, users, _) = MkRunnerWithPresets();
        var user = users.Add("u1", "password123", "user");
        users.SetModelTiers(user.Id, null, "preset:нет-такого", null);

        runner.ResolveModel(null, user.Id).Should().BeNull();
    }
}
