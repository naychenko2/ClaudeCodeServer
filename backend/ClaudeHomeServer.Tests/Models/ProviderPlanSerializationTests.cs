using System.Text.Json;
using ClaudeHomeServer.Models;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Models;

// Контракт хранения плана провайдера (разрез bbe6f109 §3): ProviderPlanRecord — то, что лежит
// в data/provider-plans.json (camelCase через опции стора, по образцу usage.json),
// ProviderPlan — доменная форма после толерантного разбора kind/unit/period.
// Инвариант аддитивной схемы (§2.8.8): неизвестное значение или отсутствующее поле не роняют
// чтение файла — запись не превращается в план, остальные читаются.
public class ProviderPlanSerializationTests
{
    // Опции стора планов (будущий ProviderPlanStore, шаг Б3) — как UsageService._opts
    private static readonly JsonSerializerOptions PlansJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
    };

    private static ProviderPlan FullPlan() => new()
    {
        Kind = ProviderPlanKinds.Provider,
        Key = "deepseek",
        DisplayName = "DeepSeek API",
        Unit = ProviderPlanUnits.Money,
        Currency = "USD",
        Amount = 100.0,
        Period = ProviderPlanPeriods.Month,
        NextPaymentDate = new DateOnly(2026, 12, 15),
        Limit = 100.0,
        Remaining = 42.5,
        RemainingAsOf = new DateOnly(2026, 12, 1),
        AutoRenew = true,
        UpdatedAt = new DateTime(2026, 12, 2, 10, 0, 0, DateTimeKind.Utc),
        UpdatedBy = "u-admin",
        ClosedPeriods =
        [
            new ProviderClosedPeriod
            {
                Start = new DateOnly(2026, 11, 15),
                End = new DateOnly(2026, 12, 15),
                Unit = ProviderPlanUnits.Money,
                Limit = 100.0,
                Amount = 100.0,
                MeasuredSpend = 74.0,
                VerdictAtClose = "ok",
            },
        ],
    };

    [Fact]
    public void ПланПолногоСостава_ПереживаетКругЧерезJSON()
    {
        var json = JsonSerializer.Serialize(ProviderPlanRecord.FromPlan(FullPlan()), PlansJson);

        // На диске — camelCase (по образцу usage.json), дата — DateOnly без времени
        json.Should().Contain("\"nextPaymentDate\":\"2026-12-15\"");
        json.Should().Contain("\"displayName\"");

        var restored = JsonSerializer.Deserialize<ProviderPlanRecord>(json, PlansJson)!;
        ProviderPlan.TryFromRecord(restored, out var plan).Should().BeTrue();

        plan.Kind.Should().Be(ProviderPlanKinds.Provider);
        plan.Key.Should().Be("deepseek");
        plan.DisplayName.Should().Be("DeepSeek API");
        plan.Unit.Should().Be(ProviderPlanUnits.Money);
        plan.Currency.Should().Be("USD");
        plan.Amount.Should().Be(100.0);
        plan.Period.Should().Be(ProviderPlanPeriods.Month);
        plan.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15));
        plan.Limit.Should().Be(100.0);
        plan.Remaining.Should().Be(42.5);
        plan.RemainingAsOf.Should().Be(new DateOnly(2026, 12, 1));
        plan.AutoRenew.Should().BeTrue();
        plan.UpdatedAt.Should().Be(new DateTime(2026, 12, 2, 10, 0, 0, DateTimeKind.Utc));
        plan.UpdatedBy.Should().Be("u-admin");
        // Закрытый период переживает круг целиком: границы, значения на момент закрытия, вердикт
        plan.ClosedPeriods.Should().HaveCount(1);
        var closed = plan.ClosedPeriods![0];
        closed.Start.Should().Be(new DateOnly(2026, 11, 15));
        closed.End.Should().Be(new DateOnly(2026, 12, 15));
        closed.MeasuredSpend.Should().Be(74.0);
        closed.VerdictAtClose.Should().Be("ok");
        plan.HasValidKindUnitPeriod().Should().BeTrue();
    }

    [Fact]
    public void НеизвестныеKindUnitPeriod_НеРоняютЧтение_ИНеСтановятсяПланом()
    {
        // Файл с планом будущего вида и планом с неизвестными значениями: первый читается,
        // второй пропускается, чтения всего файла это не отменяет (§2.8.8)
        var json = """
            [
              {"kind":"provider","key":"deepseek","unit":"money","period":"month",
               "nextPaymentDate":"2026-12-15","amount":10,"autoRenew":true},
              {"kind":"lunch","key":"weird","unit":"credits","period":"decade",
               "nextPaymentDate":"2026-12-15","amount":1,"autoRenew":true}
            ]
            """;

        var records = JsonSerializer.Deserialize<List<ProviderPlanRecord>>(json, PlansJson)!;
        records.Should().HaveCount(2);

        ProviderPlan.TryFromRecord(records[0], out var good).Should().BeTrue();
        good.Key.Should().Be("deepseek");

        // Каждая неизвестная ось по отдельности тоже не превращается в план
        ProviderPlan.TryFromRecord(records[1], out _).Should().BeFalse();
        ProviderPlanKinds.TryParse("lunch", out _).Should().BeFalse();
        ProviderPlanUnits.TryParse("credits", out _).Should().BeFalse();
        ProviderPlanPeriods.TryParse("decade", out _).Should().BeFalse();
    }

    [Fact]
    public void ПустойСписокИПустойПлан_ЧитаетсяБезИсключения()
    {
        var records = JsonSerializer.Deserialize<List<ProviderPlanRecord>>("[]", PlansJson)!;
        records.Should().BeEmpty();

        // Запись без единого поля — не исключение при разборе и не план: ключ и оси пустые
        var bare = JsonSerializer.Deserialize<ProviderPlanRecord>("{}", PlansJson)!;
        ProviderPlan.TryFromRecord(bare, out _).Should().BeFalse();
        ProviderPlan.TryFromRecord(null!, out _).Should().BeFalse();
    }

    [Fact]
    public void ОтсутствующиеПоля_ЧитаютсяЗначениямиПоУмолчанию()
    {
        // Минимальная запись: только валидные оси. AutoRenew не прислан → true (значение
        // по умолчанию плана); ClosedPeriods не прислан → пустой список, не null;
        // лимит/остаток/валюта/имя — null; даты — default.
        var json = """
            {"kind":"subscription","key":"claude-2","unit":"quota","period":"week",
             "nextPaymentDate":"2026-12-07"}
            """;

        var record = JsonSerializer.Deserialize<ProviderPlanRecord>(json, PlansJson)!;
        record.AutoRenew.Should().BeNull();

        ProviderPlan.TryFromRecord(record, out var plan).Should().BeTrue();
        plan.Kind.Should().Be(ProviderPlanKinds.Subscription);
        plan.Key.Should().Be("claude-2");
        plan.Unit.Should().Be(ProviderPlanUnits.Quota);
        plan.Period.Should().Be(ProviderPlanPeriods.Week);
        plan.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 7));
        plan.AutoRenew.Should().BeTrue();
        plan.ClosedPeriods.Should().NotBeNull().And.BeEmpty();
        plan.Limit.Should().BeNull();
        plan.Remaining.Should().BeNull();
        plan.RemainingAsOf.Should().BeNull();
        plan.Currency.Should().BeNull();
        plan.DisplayName.Should().BeNull();
        plan.UpdatedBy.Should().BeNull();
        plan.Amount.Should().Be(0);
        plan.UpdatedAt.Should().Be(default);

        // Явный false сохраняется: «подписка не продлевается» не читается как true
        var noRenew = JsonSerializer.Deserialize<ProviderPlanRecord>(
            """
            {"kind":"subscription","key":"claude-2","unit":"quota","period":"week",
             "nextPaymentDate":"2026-12-07","autoRenew":false}
            """, PlansJson)!;
        ProviderPlan.TryFromRecord(noRenew, out var stopped).Should().BeTrue();
        stopped.AutoRenew.Should().BeFalse();
    }

    [Fact]
    public void РазборОсей_ТолерантенКРегиструИПробелам_НоНеКМусору()
    {
        ProviderPlanKinds.TryParse("  Provider ", out var kind).Should().BeTrue();
        kind.Should().Be(ProviderPlanKinds.Provider);
        ProviderPlanUnits.TryParse("TOKENS", out var unit).Should().BeTrue();
        unit.Should().Be(ProviderPlanUnits.Tokens);
        ProviderPlanPeriods.TryParse("Year", out var period).Should().BeTrue();
        period.Should().Be(ProviderPlanPeriods.Year);

        ProviderPlanKinds.TryParse(null, out _).Should().BeFalse();
        ProviderPlanUnits.TryParse("", out _).Should().BeFalse();
        ProviderPlanPeriods.TryParse(" fortnight ", out _).Should().BeFalse();
    }

    [Fact]
    public void ПустыеОсиВЗаписи_НеРоняютЧтение_НоНеСтановятсяПланом()
    {
        // Запись из половины полей с пустыми осями (kind:""): разбор строки удался,
        // превращение в план — нет
        var record = JsonSerializer.Deserialize<ProviderPlanRecord>(
            """{"kind":"","key":"x","unit":"","period":"","nextPaymentDate":"2026-12-15"}""",
            PlansJson)!;
        ProviderPlan.TryFromRecord(record, out _).Should().BeFalse();
    }
}
