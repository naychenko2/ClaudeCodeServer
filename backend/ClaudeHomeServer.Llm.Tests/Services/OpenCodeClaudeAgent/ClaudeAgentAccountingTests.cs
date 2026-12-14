using ClaudeHomeServer.Services.Llm.Gateway;
using ClaudeHomeServer.Services.Llm.OpenCodeClaudeAgent;
using ClaudeHomeServer.Services.Turn;
using ClaudeHomeServer.Tests.Services.Gateway;
using FluentAssertions;
using Xunit;

namespace ClaudeHomeServer.Tests.Services.OpenCodeClaudeAgent;

// OC-ISO OC-2B · учёт расхода «opencode-claude-agent» (критерий карточки: расход только
// шлюза; деление по launchId: основной, субагенты, вспомогательные — §4.9 CUT).
// Проверяется на НАСТОЯЩЕМ шлюзе (GatewayTestKit + ServerTurnGateway): запись расхода
// считается лишь при живом маршруте шлюза (отозванный turn — расход не шлюзовый),
// нераспознанный launchId не приписывается основному, неизвестные числа — null, а не ноль.
public sealed class ClaudeAgentAccountingTests : IAsyncLifetime
{
    private readonly GatewayTestKit _kit = new();
    private readonly TurnTokenService _tokens = new(new TurnEventBus());

    public Task InitializeAsync()
    {
        _kit.Options.CurrentValue = new LlmGatewayOptions
        {
            Enabled = true, AllowSubscriptions = false, AnthropicBaseUrl = "https://anthropic.test",
        };
        return Task.CompletedTask;
    }

    public Task DisposeAsync()
    {
        _kit.Dispose();
        return Task.CompletedTask;
    }

    private ServerTurnGateway NewGateway() =>
        new(_kit.Selector, _tokens, _kit.Options);

    // Живой ход шлюза: токен выдан, маршрут CurrentRoute != null.
    private static string StartLiveTurn(ServerTurnGateway gateway)
    {
        var start = gateway.Start("owner-1", Guid.NewGuid().ToString(), "deepseek-v4-flash");
        start.Token.Should().NotBeNull(start.FailureText);
        return start.Token!.Grant.TurnId;
    }

    // ─── деление по launchId: основной, субагенты, вспомогательные ─────────────────────────

    [Fact]
    public void ДелениеПоВидам_ОсновнойСубагентыВспомогательные()
    {
        var gateway = NewGateway();
        var accounting = new ClaudeAgentAccounting(gateway);
        accounting.RegisterLaunch("launch-main", ClaudeAgentLaunchKind.Primary);
        accounting.RegisterLaunch("launch-sub-1", ClaudeAgentLaunchKind.Subagent);
        accounting.RegisterLaunch("launch-sub-2", ClaudeAgentLaunchKind.Subagent);
        // Вспомогательные (§4.9 CUT): заголовки, выжимки, сжатие, проверка списка моделей.
        accounting.RegisterLaunch("launch-title", ClaudeAgentLaunchKind.Auxiliary);
        accounting.RegisterLaunch("launch-summary", ClaudeAgentLaunchKind.Auxiliary);
        accounting.RegisterLaunch("launch-compact", ClaudeAgentLaunchKind.Auxiliary);
        accounting.RegisterLaunch("launch-models-probe", ClaudeAgentLaunchKind.Auxiliary);

        var turnId = StartLiveTurn(gateway);
        accounting.Record("launch-main", turnId, 100, 50).Should().BeTrue("маршрут шлюза жив");
        accounting.Record("launch-sub-1", turnId, 10, 5).Should().BeTrue();
        accounting.Record("launch-sub-2", turnId, 5, 2).Should().BeTrue();
        accounting.Record("launch-title", turnId, 3, 1).Should().BeTrue();

        var report = accounting.Report();
        report.Primary.Should().Be(new ClaudeAgentKindTotals(1, 0, 100, 50));
        report.Subagent.Should().Be(new ClaudeAgentKindTotals(2, 0, 15, 7),
            "субагенты — отдельный вид, не основной");
        report.Auxiliary.Should().Be(new ClaudeAgentKindTotals(1, 0, 3, 1),
            "вспомогательные (заголовки/выжимки/сжатие/проверка моделей) — отдельный вид");
        report.Unattributed.Records.Should().Be(0);
    }

    // ─── нераспознанный launchId — отдельный бакет, НЕ основной ────────────────────────────

    [Fact]
    public void НеопознанныйLaunchId_НеПриписываетсяОсновному()
    {
        var gateway = NewGateway();
        var accounting = new ClaudeAgentAccounting(gateway);
        accounting.RegisterLaunch("launch-main", ClaudeAgentLaunchKind.Primary);

        var turnId = StartLiveTurn(gateway);
        accounting.Record("launch-unknown", turnId, 10, 5).Should().BeTrue("маршрут шлюза жив — запись состоялась, но вид неизвестен");
        accounting.Record(null, turnId, 7, 3).Should().BeTrue();
        accounting.Record("", turnId, 1, 1).Should().BeTrue();

        var report = accounting.Report();
        report.Unattributed.Should().Be(new ClaudeAgentKindTotals(3, 0, 18, 9),
            "неопознанный/пустой launchId — отдельный бакет, вид не угадывается");
        report.Primary.Records.Should().Be(0,
            "незнание вида — не основание записывать расход на счёт основного хода");
    }

    // ─── неизвестные числа — null, а не ноль ───────────────────────────────────────────────

    [Fact]
    public void НеизвестныеЧисла_НеНоль()
    {
        var gateway = NewGateway();
        var accounting = new ClaudeAgentAccounting(gateway);
        accounting.RegisterLaunch("launch-main", ClaudeAgentLaunchKind.Primary);

        var turnId = StartLiveTurn(gateway);
        accounting.Record("launch-main", turnId, null, 50).Should().BeTrue();

        var report = accounting.Report();
        report.Primary.Records.Should().Be(1);
        report.Primary.UnknownUsage.Should().Be(1);
        report.Primary.InputTokens.Should().BeNull(
            "неизвестное — null, а не ноль: сумма вида не доказуема");
        report.Primary.OutputTokens.Should().BeNull(
            "частично неизвестная запись обнуляет доказуемость ВСЕЙ суммы вида");

        // Поздняя известная запись сумму не «вылечивает»: одна неизвестная портит вид.
        accounting.Record("launch-main", turnId, 10, 5).Should().BeTrue();
        accounting.Report().Primary.Should().Be(new ClaudeAgentKindTotals(2, 1, null, null));
    }

    // ─── расход только шлюза: мёртвый/отсутствующий маршрут — запись отклоняется ───────────

    [Fact]
    public void РасходТолькоШлюза_МёртвыйМаршрутОтклоняется()
    {
        var gateway = NewGateway();
        var accounting = new ClaudeAgentAccounting(gateway);
        accounting.RegisterLaunch("launch-main", ClaudeAgentLaunchKind.Primary);

        var turnId = StartLiveTurn(gateway);
        accounting.Record("launch-main", turnId, 1, 1).Should().BeTrue("пока маршрут жив — расход шлюзовый");

        // Ход завершён: токен отозван (End по выходу/kill/сбою запуска) — маршрут мёртв.
        gateway.End(turnId);
        gateway.CurrentRoute(turnId).Should().BeNull("отозванный токен: маршрут не найден");
        accounting.Record("launch-main", turnId, 1, 1).Should().BeFalse(
            "расход без живого маршрута шлюза не считается (инвариант: расход только шлюза)");
        // Без turnId расход неподтверждаем — тоже отклоняется.
        accounting.Record("launch-main", null, 1, 1).Should().BeFalse();

        accounting.Report().Primary.Should().Be(new ClaudeAgentKindTotals(1, 0, 1, 1),
            "отклонённые записи в отчёт не попадают");

        // Без шлюза учёт не ведётся вовсе: расход нечем подтвердить.
        var bare = new ClaudeAgentAccounting(gateway: null);
        bare.RegisterLaunch("launch-main", ClaudeAgentLaunchKind.Primary);
        bare.Record("launch-main", turnId, 1, 1).Should().BeFalse();
        bare.Report().Primary.Records.Should().Be(0);
    }
}