using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Tests.Helpers;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Services;

// Каталог провайдера glm в отгружаемом appsettings.json. Тест смотрит именно на РЕАЛЬНЫЙ
// файл, а не на синтетический конфиг: 19.08.2026 линейка пересобрана под живые пробы z.ai
// (glm-5.2/5.1/5 → алиасы glm-5.3, glm-4.5-air → алиас glm-4.7), и цена ошибки здесь —
// окно контекста хода: BuildCliEnv ставит CLAUDE_CODE_MAX_CONTEXT_TOKENS по ТОЧНОМУ id
// каталога, поэтому пин на исчезнувший id молча возвращает чат к окну по умолчанию.
public class GlmCatalogTests
{
    // Отгружаемый appsettings.json сервера: ищем вверх от каталога сборки тестов —
    // путь одинаково работает и из bin проекта, и из общего --artifacts-path, и на CI
    private static string AppSettingsPath()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (; dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "ClaudeHomeServer", "appsettings.json");
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException("Не найден appsettings.json сервера от " + AppContext.BaseDirectory);
    }

    // Реальный каталог + ключ провайдера (в отгружаемом файле ApiKey пустой = выключен)
    private static LlmProviderRegistry RealRegistry() => new(new ConfigurationBuilder()
        .AddJsonFile(AppSettingsPath())
        .AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["LlmProviders:glm:ApiKey"] = "zai-key",
            ["ClaudeUserProfileDir"] = TestConfig.EmptyClaudeProfileDir(),
        })
        .Build());

    [Fact]
    public void Каталог_СодержитТолькоДействующиеМодели()
    {
        var ids = RealRegistry().GetByKey("glm")!.Models.Select(m => m.Id).ToList();

        // 21.11.2026 (40733521d, по решению Андрея) добавлена запись Flash с окном 1M: суффикс
        // [1m] разбирает CLI (тот же механизм, что у glm-5.3[1m], см. #comment-models провайдера),
        // и на неё переведён TierStrong — поэтому она обязана быть в каталоге, а прямой REST её
        // не знает (см. ПрямойREST_СодержитТеЖеМоделиБезСуффикса).
        // Чистка 23.11.2026 (005baf4e5): карточки названы ролями («Сильная/Универсальная/Лёгкая»),
        // базовая запись glm-5.3 (200K) снята — расширенное окно в Coding Plan включает только
        // суффикс, а без карточки id всё равно рабочий: резолвится провайдером по префиксу, окно
        // для него считает CLI и это те же 200K, что объявляла снятая карточка (fail-open,
        // см. LlmProviderRegistry.BuildCliEnv). Зрение разное по моделям — SupportsImages=true
        // стоит только на записях Flash (см. #comment-images провайдера).
        ids.Should().Equal("glm-5.3[1m]", "glm-5.3-flash[1m]", "glm-5.3-flash");
    }

    // Ради этого всё и затевалось: суффикс окна должен доезжать до CLI числом 1M
    [Fact]
    public void BuildCliEnv_Glm53_1m_СтавитОкно1M()
    {
        var env = RealRegistry().BuildCliEnv("glm-5.3[1m]")!;

        env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"].Should().Be("1000000");
        env["ANTHROPIC_MODEL"].Should().Be("glm-5.3[1m]");
    }

    // Базовой карточки 200K в каталоге нет с 23.11.2026 (снята чисткой 005baf4e5), но голый id
    // остаётся рабочим: до провайдера его доводит резолв по префиксу, а пина окна нет — CLI сам
    // считает такому id 200K, то есть окно равно снятому числу карточки и чат не уезжает на чужой
    // эндпоинт. Это и адресат GlmModelAliasMigration: старые сессии на glm-5.3 живы (см.
    // КартаМиграции_ИсточникиУшлиАдресатыЖивые).
    [Fact]
    public void BuildCliEnv_Glm53_БезКарточки_РезолвитсяПровайдером_ПинаОкнаНет()
    {
        var env = RealRegistry().BuildCliEnv("glm-5.3")!;

        env["ANTHROPIC_MODEL"].Should().Be("glm-5.3");
        env.Should().NotContainKey("CLAUDE_CODE_MAX_CONTEXT_TOKENS");
    }

    // Уровни каталога обязаны указывать на существующие записи — иначе слот резолвится
    // в id, которого в каталоге нет, и окно снова теряется
    [Fact]
    public void Уровни_УказываютНаМоделиКаталога()
    {
        var glm = RealRegistry().GetByKey("glm")!;
        var ids = glm.Models.Select(m => m.Id).ToList();

        ids.Should().Contain(glm.TierStrong).And.Contain(glm.TierMedium).And.Contain(glm.TierWeak);
        ids.Should().Contain(glm.MediumModel).And.Contain(glm.SmallModel);
    }

    // Каждый адресат миграции обязан быть живым id провайдера — его карточкой или его прямой
    // моделью (тот же файл объявляет и то, и другое), а каждый источник — исчезнуть из карточек:
    // иначе миграция переписала бы пины на такой же мёртвый id.
    // 23.11.2026 (005baf4e5): базовая карточка glm-5.3 снята из LlmProviders, но сам id жив —
    // он остался прямой моделью в CheapHttpSources:glm, и на него смотрит карта. Резолв по
    // префиксу здесь не доказательство: под него подошёл бы и выдуманный «glm-9x» (проверено
    // мутацией карты).
    [Fact]
    public void КартаМиграции_ИсточникиУшлиАдресатыЖивые()
    {
        var ids = RealRegistry().GetByKey("glm")!.Models.Select(m => m.Id).ToList();
        var direct = new ConfigurationBuilder().AddJsonFile(AppSettingsPath()).Build()
            .GetSection("CheapHttpSources:glm:Models").GetChildren().Select(m => m["Id"]).ToList();

        foreach (var (from, to) in GlmModelAliasMigration.Map)
        {
            ids.Should().NotContain(from, "алиас z.ai в каталоге держать нельзя");
            (ids.Contains(to) || direct.Contains(to)).Should().BeTrue(
                $"адресат «{to}» обязан быть карточкой провайдера или его прямой моделью — иначе это мёртвый id");
        }
    }

    // Прямой REST (CheapHttpSources) знает те же модели, кроме записи с суффиксом окна —
    // такого id у z.ai не существует
    [Fact]
    public void ПрямойREST_СодержитТеЖеМоделиБезСуффикса()
    {
        var config = new ConfigurationBuilder().AddJsonFile(AppSettingsPath()).Build();
        var ids = config.GetSection("CheapHttpSources:glm:Models").GetChildren()
            .Select(m => m["Id"]).ToList();

        // Чистка каталога 21.11.2026: glm-4.7 убрана и отсюда — прямой REST знает только
        // кураторские id, пинов на 4.7 в сторе нет (см. GlmModelAliasMigration).
        // 23.11.2026: базовая glm-5.3 снята из карточек провайдера (выбор в пикере), но здесь
        // она остаётся осознанно: прямой путь знает живой id z.ai, и на него же смотрит
        // адресат миграции (см. КартаМиграции_ИсточникиУшлиАдресатыЖивые).
        ids.Should().Equal("glm-5.3", "glm-5.3-flash");
    }
}
