using System.Text.RegularExpressions;
using ClaudeHomeServer.Services.Team;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// Мост в командные механики: серверный мини-каталог
// TeamMechanicsPromptCatalog обязан совпадать по id с union TeamMechanicId фронтового
// реестра (frontend/src/features/team/teamMechanics.ts) — тест читает фронтовый файл
// напрямую, третьей копии списка нет. Путь строится от корня репозитория через
// Path.Combine (без Windows-литералов — CI гоняет тесты на Linux).
public class TeamMechanicsCatalogTests
{
    private static string? FindTeamMechanicsTs()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName,
                "frontend", "src", "features", "team", "teamMechanics.ts");
            if (File.Exists(candidate)) return candidate;
            dir = dir.Parent;
        }
        return null;
    }

    [SkippableFact]
    public void КаталогМеханик_СовпадаетПоId_СФронтовымРеестром()
    {
        var path = FindTeamMechanicsTs();
        Skip.If(path is null, "teamMechanics.ts не найден (сборка вне дерева репозитория)");

        var source = File.ReadAllText(path!);
        var union = Regex.Match(source, @"export type TeamMechanicId =(?<body>[^;]*);",
            RegexOptions.Singleline);
        union.Success.Should().BeTrue("union TeamMechanicId обязан существовать в teamMechanics.ts");

        var frontIds = Regex.Matches(union.Groups["body"].Value, "'([A-Za-z]+)'")
            .Select(m => m.Groups[1].Value)
            .ToList();
        frontIds.Should().NotBeEmpty("union обязан перечислять id механик");

        TeamMechanicsPromptCatalog.All.Select(m => m.Id)
            .Should().BeEquivalentTo(frontIds,
                "серверный каталог механик не смеет дрейфовать от TeamMechanicId фронта");
    }

    [Fact]
    public void БлокПромпта_ФильтруетсяПоСкиллам_ИДержитПротоколМаркера()
    {
        // Без скиллов остаются только механики без requiredSkill
        var none = TeamMechanicsPromptCatalog.BuildPromptBlock(
            new HashSet<string>(StringComparer.OrdinalIgnoreCase));
        none.Should().NotBeNull();
        none.Should().Contain("discuss").And.Contain("implementMode");
        none.Should().NotContain("- panel —").And.NotContain("- qa —");
        none.Should().Contain("<team-mechanic id=");

        // Протокол повторного предложения: можно при изменении темы, нельзя после отказа
        none.Should().Contain("Повторное предложение той же механики");
        none.Should().Contain("не предлагай вновь");

        // Установленный скилл добавляет свою механику
        var withPanel = TeamMechanicsPromptCatalog.BuildPromptBlock(
            new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "panel-of-experts" });
        withPanel.Should().Contain("- panel —");
    }

    [Fact]
    public void КаталогМеханик_Имена_СовпадаютСФронтом()
    {
        // ADR-043 §1.6: «implementMode» в меню зовётся «Запустить фичу командой» —
        // переименование обязано доехать до серверного каталога синхронно с фронтом,
        // иначе модель видит одно имя, человек в меню другое. Реестр фронта читается
        // напрямую (по образцу теста выше): id/group/name механики лежат на одной строке
        var path = FindTeamMechanicsTs();
        Skip.If(path is null, "teamMechanics.ts не найден (сборка вне дерева репозитория)");

        var source = File.ReadAllText(path!);
        var frontNames = Regex.Matches(source, @"id: '([A-Za-z]+)', group: '[^']*', name: '([^']+)'")
            .GroupBy(m => m.Groups[1].Value, StringComparer.Ordinal)
            .ToDictionary(g => g.Key, g => g.Last().Groups[2].Value, StringComparer.Ordinal);
        frontNames.Should().NotBeEmpty("реестр обязан перечислять механики с именами");

        foreach (var mechanic in TeamMechanicsPromptCatalog.All)
            frontNames.Should().ContainKey(mechanic.Id)
                .WhoseValue.Should().Be(mechanic.Name,
                    $"имя механики «{mechanic.Id}» на сервере обязано совпадать с реестром фронта");
    }

    // Перевод на новые скиллы OMC (решение 15.12): ultraqa/sciomc удалены в 5.8.x,
    // qa едет на verify («доказать, что изменение работает»), sci — на research
    // («исследование с источниками»). Сторож не даёт каталогу откатиться на старые
    // скиллы и разойтись с requiredSkill реестра фронта.
    [Fact]
    public void КаталогМеханик_QAИSci_ВерификацияИИсследованиеВместоUltraqaSciomc()
    {
        var qa = TeamMechanicsPromptCatalog.All.First(m => m.Id == "qa");
        var sci = TeamMechanicsPromptCatalog.All.First(m => m.Id == "sci");
        qa.RequiredSkill.Should().Be("oh-my-claudecode:verify");
        sci.RequiredSkill.Should().Be("oh-my-claudecode:research");

        TeamMechanicsPromptCatalog.All
            .Should().NotContain(m => m.RequiredSkill == "oh-my-claudecode:ultraqa"
                                    || m.RequiredSkill == "oh-my-claudecode:sciomc",
                "ultraqa/sciomc удалены из OMC 5.8.x — запускать новые ходы на них нельзя");

        // Синхрон с реестром фронта: блок TEAM_MECHANICS разбирается по id, requiredSkill
        // сравнивается по КАЖДОЙ механике. Contains по всему файлу не ловил перестановку
        // скиллов между механиками (qa↔sci): подстроки оставались в файле, дрейф не краснел
        var path = FindTeamMechanicsTs();
        Skip.If(path is null, "teamMechanics.ts не найден (сборка вне дерева репозитория)");
        var source = File.ReadAllText(path!);
        var block = Regex.Match(source, @"export const TEAM_MECHANICS[^=]*=\s*\[(?<body>.*?)\n\];",
            RegexOptions.Singleline);
        block.Success.Should().BeTrue("в teamMechanics.ts обязан быть блок TEAM_MECHANICS");

        // id → requiredSkill по границам записей реестра (записи перечислены выше по файлу,
        // лениый переход не выходит за пределы записи: requiredSkill есть у каждой)
        var frontSkills = Regex.Matches(block.Groups["body"].Value,
                @"id: '([A-Za-z]+)', group: '[^']*',[\s\S]*?requiredSkill: (?:'(?<skill>[^']+)'|null)")
            .GroupBy(m => m.Groups[1].Value, StringComparer.Ordinal)
            .ToDictionary(g => g.Key,
                g => g.First().Groups["skill"].Success ? g.First().Groups["skill"].Value : null,
                StringComparer.Ordinal);
        frontSkills.Keys.Should().NotBeEmpty("реестр обязан перечислять механики с requiredSkill");

        foreach (var mechanic in TeamMechanicsPromptCatalog.All)
            frontSkills.Should().ContainKey(mechanic.Id)
                .WhoseValue.Should().Be(mechanic.RequiredSkill,
                    $"requiredSkill механики «{mechanic.Id}» во фронте обязан совпадать с каталогом по id");

        source.Should().NotContain("requiredSkill: 'oh-my-claudecode:ultraqa'");
        source.Should().NotContain("requiredSkill: 'oh-my-claudecode:sciomc'");
    }
}
