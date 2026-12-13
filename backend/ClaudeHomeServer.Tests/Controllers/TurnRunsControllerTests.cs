using System.Text.Json;
using ClaudeHomeServer.Controllers;
using ClaudeHomeServer.Services.Llm;
using FluentAssertions;
using Microsoft.AspNetCore.Mvc;

namespace ClaudeHomeServer.Tests.Controllers;

// B2 (карточка 348c6d65): пара «что запросили × что ушло в --effort» отдаётся в ответе
// GET api/turns/runs. Контроллер сериализует паспорт целиком (recent = runs.Recent), проекции,
// которая могла бы срезать поля, нет — тест держит именно поверхность ответа.
public class TurnRunsControllerTests
{
    private static TurnRunPassport Passport(string sessionId) =>
        new(sessionId, DateTime.UtcNow.AddSeconds(-30), DateTime.UtcNow, 30, "success",
            "opus", "claude", "opus", "claude", 1, 0, 0, ["opus"], null, null, 120_000,
            DateTime.UtcNow)
        {
            EffortRequested = "xhigh",
            EffortApplied = "medium",
        };

    [Fact]
    public void Get_ОтдаётПаруУсилияВОтвете()
    {
        var log = new TurnRunLog();
        log.Record(Passport("s-effort"));

        var ok = new TurnRunsController(log).Get(50).Should().BeOfType<OkObjectResult>().Subject;

        // Те же опции, что у MVC по умолчанию: camelCase, null-поля пишутся.
        var json = JsonSerializer.Serialize(ok.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        json.Should().Contain("\"effortRequested\":\"xhigh\"")
            .And.Contain("\"effortApplied\":\"medium\"");
    }

    [Fact]
    public void Get_БезЗамеров_ПоляУсилияNull()
    {
        var log = new TurnRunLog();
        log.Record(Passport("s-no-effort") with { EffortRequested = null, EffortApplied = null });

        var ok = new TurnRunsController(log).Get(50).Should().BeOfType<OkObjectResult>().Subject;

        var json = JsonSerializer.Serialize(ok.Value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        json.Should().Contain("\"effortRequested\":null")
            .And.Contain("\"effortApplied\":null");
    }
}
