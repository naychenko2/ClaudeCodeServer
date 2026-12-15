using System.Text.Json.Nodes;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.Harness;

// H6P (подзадача 7903df30): ask-политика прав стенда для сценариев permission-deny и
// limited-persona; остальные сценарии её не получают.
public sealed class HarnessPermissionAskTests
{
    private static HarnessCase CaseOf(string id) =>
        HarnessCaseSet.Load().Cases.First(c => c.Id == id);

    [Fact]
    public void PermissionDeny_ПроситРазрешениеНаEdit()
    {
        HarnessCcsRealSurface.PermissionAskActions(CaseOf("permission-deny"))
            .Should().Equal("edit");
    }

    [Fact]
    public void LimitedPersona_ПроситРазрешениеРовноНаЗапрещённыеИнструменты()
    {
        HarnessCcsRealSurface.PermissionAskActions(CaseOf("limited-persona"))
            .Should().BeEquivalentTo(new[] { "notes_create", "tasks_create", "edit" },
                "ask-политика — ровно blockedTools сценария, чтобы отказ измерялся");
    }

    [Fact]
    public void ОбычныеСценарии_AskПолитикиНет()
    {
        HarnessCcsRealSurface.PermissionAskActions(CaseOf("definition")).Should().BeNull();
        HarnessCcsRealSurface.PermissionAskActions(CaseOf("task-create")).Should().BeNull();
    }

    [Fact]
    public void ContentionExtra_ДобавляетсяВБлокContention_SharedBusyНеПеретирается()
    {
        var metrics = new JsonObject { ["sharedBusy"] = false };
        var row = new HarnessRunMeasure(
            "v", "claude-code", "claude-code", "native", "definition", "cold", 1,
            "ccs-real", new HarnessRunRoute("local-anthropic", "qwen3.8-27b-video"), null,
            null, "repo-base", 1, "digest", HarnessRunVerdict.Success, true,
            metrics, [], HarnessRunNetwork.NoTrace("local-anthropic", null),
            new JsonObject
            {
                ["sharedBusy"] = true, // попытка подменить метрику через extra — игнорируется
                ["gpuArbiter"] = new JsonObject { ["evicted"] = false },
            });

        var contention = HarnessRunMeasureContract.ContentionJson(row);
        contention["sharedBusy"]!.GetValue<bool>().Should().BeFalse(
            "единственный источник sharedBusy — метрика прогона");
        contention["gpuArbiter"]!["evicted"]!.GetValue<bool>().Should().BeFalse();
    }
}
