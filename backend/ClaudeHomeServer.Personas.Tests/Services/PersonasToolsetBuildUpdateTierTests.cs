using System.Text.Json.Nodes;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

/// <summary>
/// Проброс тир-ячеек (ADR-007 §2) из аргументов <c>personas_update</c> в
/// <see cref="ClaudeHomeServer.Services.Mcp.Http.PersonasToolset"/>.
/// Семантика бэкенда: null — не менять, "" — сбросить к наследованию от специальности,
/// иначе — id модели или preset:{id}. Проглатывание "" в null делает сброс недоступным,
/// поэтому важен не только happy-path, но и пустая строка.
/// </summary>
public class PersonasToolsetBuildUpdateTierTests
{
    private static JsonObject Args(params (string Key, string Value)[] pairs)
    {
        var obj = new JsonObject();
        foreach (var (k, v) in pairs) obj[k] = v;
        return obj;
    }

    [Fact]
    public void ВсеТриЯчейкиПрокидываютсяВUpdatePersonaRequest()
    {
        // Любой несущий аргумент помимо тир-ячеек нужен, чтобы BuildUpdateRequest не
        // вернул null (короткая ветка «только чтение текущей персоны» в обработчике
        // personas_update). Здесь это memoryEnabled — он ничего не правит и не мешает.
        var args = Args(
            ("id", "p1"),
            ("memoryEnabled", "true"),
            ("tierStrong", "claude-opus-4-8"),
            ("tierMedium", "preset:balanced"),
            ("tierWeak", ""));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.TierStrong.Should().Be("claude-opus-4-8");
        req.TierMedium.Should().Be("preset:balanced");
        // Пустая строка обязана дойти как пустая строка — сброс к наследованию.
        req.TierWeak.Should().Be("");
    }

    [Fact]
    public void ОтсутствиеТирЯчеекДаётNull()
    {
        // Несущий аргумент помимо тир-ячеек — memoryEnabled. Без него метод вернул бы null
        // (короткая ветка «только чтение»).
        var args = Args(("id", "p1"), ("memoryEnabled", "true"));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.TierStrong.Should().BeNull();
        req.TierMedium.Should().BeNull();
        req.TierWeak.Should().BeNull();
    }

    [Fact]
    public void ТолькоОднаТирЯчейкаПрокидываетсяБезКасанияОстальных()
    {
        // Частичная правка — одна ячейка задана, остальные null.
        var args = Args(("id", "p1"), ("memoryEnabled", "true"), ("tierMedium", "preset:economy"));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.TierStrong.Should().BeNull();
        req.TierMedium.Should().Be("preset:economy");
        req.TierWeak.Should().BeNull();
    }

    [Fact]
    public void ПустаяСтрокаВТирЯчейкеНеПревращаетсяВNull()
    {
        // Граничный кейс, который OptionalArg проглотил бы как null —
        // именно поэтому в BuildUpdateRequest тиры идут через ContainsKey + StringArg.
        var args = Args(("id", "p1"), ("memoryEnabled", "true"), ("tierStrong", ""));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.TierStrong.Should().Be("", "пустая строка обязана дойти до контроллера "
            + "как сброс к наследованию, а не как «не менять»");
        req.TierMedium.Should().BeNull();
        req.TierWeak.Should().BeNull();
    }

    [Fact]
    public void GenderFemaleПрокидываетсяВUpdatePersonaRequest()
    {
        var args = Args(("id", "p1"), ("memoryEnabled", "true"), ("gender", "female"));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.Gender.Should().Be(ClaudeHomeServer.Models.PersonaGender.Female);
    }

    [Fact]
    public void GenderUnspecifiedПрокидываетсяКакСброс()
    {
        var args = Args(("id", "p1"), ("memoryEnabled", "true"), ("gender", "unspecified"));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.Gender.Should().Be(ClaudeHomeServer.Models.PersonaGender.Unspecified);
    }

    [Fact]
    public void ОтсутствиеGenderДаётNullНеМенять()
    {
        var args = Args(("id", "p1"), ("memoryEnabled", "true"));

        var req = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .BuildUpdateRequest(args, sessionProjectId: null);

        req.Should().NotBeNull();
        req!.Gender.Should().BeNull("gender не передан — не менять");
    }

    [Fact]
    public void СхемаEffortЯчеек_БезEnum_ПустаяСтрокаПроходитСтрогийКлиент()
    {
        // «Пустая строка — сбросить» обязана проходить строгого клиента: enum шкалы отверг
        // бы "" (сброс стал бы недоступен). Шкалу в описании берём из ModelCellRules.EffortScale
        // (единственный источник, не хардкод) — хвост R1 п.2. Схема не должна отвергать
        // легитимное: проверку значений несёт бэкенд (ModelCellRules.ValidateEffortCell).
        var update = ClaudeHomeServer.Services.Mcp.Http.PersonasToolset
            .ManageHeadTools(true).Single(t => t.Name == "personas_update");
        var props = update.InputSchema["properties"]!.AsObject();
        foreach (var key in new[] { "effortStrong", "effortMedium", "effortWeak" })
        {
            var cell = props[key]!.AsObject();
            cell.TryGetPropertyValue("enum", out _).Should().BeFalse(
                $"{key}: enum несовместим с «пустая строка — сбросить» у строгого клиента");
            cell["type"]!.GetValue<string>().Should().Be("string");
            cell["description"]!.GetValue<string>()
                .Should().Contain(string.Join("/", ClaudeHomeServer.Services.Llm.ModelCellRules.EffortScale),
                    "шкала в описании берётся из единственного источника, не хардкод");
        }
    }
}
