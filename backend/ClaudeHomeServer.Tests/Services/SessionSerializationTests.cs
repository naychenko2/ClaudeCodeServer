using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Services;

// C1c (I5, ADR-043): хранение стадии и волн удалено из SessionTeamImplement. Контракт
// совместимости: СТАРЫЙ data/sessions.json со всеми удалёнными полями (Stage,
// StageBeforeDecision, WaveNumber, ClosedWave, PlannedWaves, WaveStartedAt,
// WaveActivityAt) читается без ошибки — System.Text.Json игнорирует свойства, которых
// нет в модели, формат бэкапа не меняется. Единственное хранимое поле фазы — Phase.
//
// Опции десериализации — те же, что у стора сессий (SessionStore._jsonOpts): строковые
// enum'ы (JsonStringEnumConverter). Имя свойства в JSON — как объявлено в модели
// (PascalCase): в sessions.json поля лежат именно так.
public class SessionSerializationTests
{
    // Опции как у стора сессий: enum строками, при чтении принимается и старый числовой формат.
    private static readonly JsonSerializerOptions Opts = new()
    {
        Converters = { new JsonStringEnumConverter() },
    };

    // Полный набор удалённых полей в старом виде: строковые enum'ы, даты ISO, числа.
    private const string LegacyTeamJson = """
        {
            "Stage": "Wave",
            "StageBeforeDecision": "Planning",
            "WaveNumber": 2,
            "ClosedWave": 1,
            "PlannedWaves": 3,
            "WaveStartedAt": "2026-01-01T00:00:00Z",
            "WaveActivityAt": "2026-01-02T00:00:00Z",
            "Phase": "Interview",
            "AutoWaves": true,
            "FeatureId": "feat-1",
            "PlanVersion": 4,
            "InterviewRounds": 1
        }
        """;

    [Fact]
    public void СтарыйJsonСоСтадиейИВолнами_ЧитаетсяБезОшибки()
    {
        // Мутация-сторож: вернуть в SessionTeamImplement свойство Stage → тест не краснеет
        // (десериализация всё равно пройдёт), поэтому ниже есть reflection-ассерт
        // об отсутствии свойства. Сам десериализационный ассерт ловит обратную мутацию:
        // JsonExtensionData/строгий режим или переименование Phase.
        var team = JsonSerializer.Deserialize<SessionTeamImplement>(LegacyTeamJson, Opts);

        team.Should().NotBeNull();
        // Единственное хранимое поле фазы читается из старого JSON.
        team!.Phase.Should().Be(TeamImplementPhase.Interview);
        // Остальные живые поля тоже читаются.
        team.FeatureId.Should().Be("feat-1");
        team.PlanVersion.Should().Be(4);
        team.InterviewRounds.Should().Be(1);
    }

    [Fact]
    public void СтарыйJsonВнутриСессии_ЧитаетсяБезОшибки()
    {
        // Тот же контракт на уровне Session (так sessions.json и устроен: сессия → teamImplement).
        var sessionJson = """
            {
                "Id": "chat-1",
                "Name": "штаб",
                "TeamImplement": %s
            }
            """.Replace("%s", LegacyTeamJson);

        var session = JsonSerializer.Deserialize<Session>(sessionJson, Opts);

        session.Should().NotBeNull();
        session!.TeamImplement.Should().NotBeNull();
        session.TeamImplement!.Phase.Should().Be(TeamImplementPhase.Interview);
    }

    [Fact]
    public void СтарыйJsonСЧисловымEnum_ЧитаетсяБезОшибки()
    {
        // До перехода на строковые enum'ы Phase мог лежать числом: конвертер принимает
        // и старый формат (комментарий SessionStore._jsonOpts). Удалённые поля здесь
        // тоже числом — их всё равно игнорируют.
        var json = """
            {
                "Stage": 3,
                "WaveNumber": 1,
                "Phase": 1
            }
            """;

        var team = JsonSerializer.Deserialize<SessionTeamImplement>(json, Opts);

        team.Should().NotBeNull();
        team!.Phase.Should().Be(TeamImplementPhase.Interview);
    }

    [Fact]
    public void УдалённыеПоляОтсутствуютВМодели()
    {
        // Reflection-сторож I5: в SessionTeamImplement нет ни одного из удалённых
        // волновых/стадиевых свойств. Мутация-проверка: вернуть одно из свойств →
        // тест покраснеет.
        var removed = new[]
        {
            "Stage", "StageBeforeDecision", "WaveNumber", "ClosedWave",
            "PlannedWaves", "WaveStartedAt", "WaveActivityAt",
        };
        foreach (var name in removed)
            typeof(SessionTeamImplement).GetProperty(name, BindingFlags.Public | BindingFlags.Instance)
                .Should().BeNull($"свойство {name} удалено из модели (I5, C1c)");
    }

    [Fact]
    public void НоваяСессияСерилиализуетсяБезУдалённыхПолей()
    {
        // Обратный контракт: при записи новый sessions.json не содержит удалённых полей —
        // формат бэкапа не раздувается, старые поля не resurrect-ятся.
        var team = new SessionTeamImplement { Phase = TeamImplementPhase.Interview, FeatureId = "f" };

        var json = JsonSerializer.Serialize(team, Opts);

        json.Should().NotContain("Stage");
        json.Should().NotContain("WaveNumber");
        json.Should().NotContain("ClosedWave");
        json.Should().NotContain("PlannedWaves");
        json.Should().NotContain("WaveStartedAt");
        json.Should().NotContain("WaveActivityAt");
        json.Should().Contain("\"Phase\"");
    }
}