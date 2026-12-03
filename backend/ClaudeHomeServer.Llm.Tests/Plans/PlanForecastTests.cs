using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;

namespace ClaudeHomeServer.Tests.Plans;

// Чистая математика прогноза: цикл (календарный, не «30 дней»), приоритет остатка,
// вердикты и пороги. Без DI и диска — вход собирается прямо в тесте.
public class PlanForecastTests
{
    private static ProviderPlan Plan(
        DateOnly nextPayment, string period = ProviderPlanPeriods.Month,
        double? limit = 100, double? remaining = null, bool autoRenew = true,
        string unit = ProviderPlanUnits.Money, string? currency = "USD") => new()
    {
        Kind = ProviderPlanKinds.Provider,
        Key = "test-provider",
        Unit = unit,
        Currency = currency,
        Amount = 10,
        Period = period,
        NextPaymentDate = nextPayment,
        Limit = limit,
        Remaining = remaining,
        AutoRenew = autoRenew,
    };

    // === Цикл: календарная арифметика, не «30 дней» ===

    [Fact]
    public void Cycle_МесяцФевраль_ГраницыКалендарные()
    {
        // Оплата 1 марта, сегодня середина февраля: цикл — весь февраль (28 дней),
        // а не «30 дней назад от оплаты» (январь-фрагмент).
        var cycle = PlanCycle.ForPeriod(new DateOnly(2026, 3, 1), ProviderPlanPeriods.Month, new DateOnly(2026, 2, 15));

        cycle.Start.Should().Be(new DateOnly(2026, 2, 1));
        cycle.DaysTotal.Should().Be(28);
        cycle.DaysElapsed.Should().Be(14);
        cycle.DaysLeft.Should().Be(14);
    }

    [Fact]
    public void Cycle_ГодИНеделя_ГраницыКалендарные()
    {
        var year = PlanCycle.ForPeriod(new DateOnly(2027, 3, 1), ProviderPlanPeriods.Year, new DateOnly(2026, 12, 3));
        year.Start.Should().Be(new DateOnly(2026, 3, 1));
        year.DaysTotal.Should().Be(365);

        var week = PlanCycle.ForPeriod(new DateOnly(2026, 12, 7), ProviderPlanPeriods.Week, new DateOnly(2026, 12, 3));
        week.Start.Should().Be(new DateOnly(2026, 11, 30));
        week.DaysTotal.Should().Be(7);
        week.DaysElapsed.Should().Be(3);
    }

    // === Единицы и валюта ===

    [Fact]
    public void ResolveRemaining_ПланВТокенах_ЕдиницНеСмотрит_ГраницуБалансаДержитВызывающий()
    {
        // Чистая функция единиц не различает: USD-баланс в tokens-план не должен приносить
        // вызывающий (ProviderPlanService берёт баланс только для unit=money). Этот тест
        // держит контракт функции: без проверки unit — что и ждёт вызывающий.
        var tokens = Plan(new DateOnly(2026, 12, 15), unit: ProviderPlanUnits.Tokens, currency: null);
        var r = PlanForecast.ResolveRemaining(tokens, balanceRemaining: 50, spentInCycle: null);
        r.Remaining.Should().Be(50);
        r.Source.Should().Be("balance");
    }

    [Fact]
    public void Predict_ЛимитНевUSD_ТемпИзUSDНеВычитается_CurrencyMismatch()
    {
        // План, записанный до запрета валюты (старый файл): темп всегда измеряется в USD
        // (Spend/balance), лимит — в RUB: арифметики нет даже при полном наборе данных,
        // и вымышленных сумм нет.
        var today = new DateOnly(2026, 12, 3);
        var f = PlanForecast.Predict(
            Plan(new DateOnly(2026, 12, 15), limit: 100, unit: ProviderPlanUnits.Money, currency: "RUB"),
            today, balanceRemaining: null, balanceCurrency: null, spentCycle: 30, spentRate: 30, rateDays: 10);

        f.Verdict.Should().Be(PlanVerdicts.CurrencyMismatch);
        f.Remaining.Should().BeNull();
        f.RatePerDay.Should().BeNull();
    }

    [Fact]
    public void Predict_ВалютаПуста_НечегоСравнивать_ПрогнозПоРучномуОстатку() {
        // Пустая валюта — план её не заявлял (стор такие записи принимает): «разошлись» тут
        // не про что — прогноз идёт по ручному остатку, как у плана без валюты.
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.Predict(
            Plan(new DateOnly(2026, 12, 15), limit: 100, remaining: 20, currency: ""),
            today, balanceRemaining: null, balanceCurrency: null, spentCycle: 10, spentRate: 10, rateDays: 10);

        f.Verdict.Should().NotBe(PlanVerdicts.CurrencyMismatch);
        f.Remaining.Should().Be(20);
        f.RemainingSource.Should().Be("manual");
        // цикл 15.11–15.12: daysElapsed 25, daysLeft 5; темп 1/день → к оплате 15 из 100.
        f.Verdict.Should().Be(PlanVerdicts.Ok);
        f.RemainingAtPayment.Should().Be(15);
    }

    [Fact]
    public void Predict_ВалютаПуста_БалансUSD_НеРазошлись_ОстатокПоБалансу() {
        // Тот же класс по ветке «баланс против плана»: USD-баланс против плана без валюты —
        // не конфликт валют, остаток берётся из баланса как обычно.
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.Predict(
            Plan(new DateOnly(2026, 12, 15), limit: 100, currency: ""),
            today, balanceRemaining: 70, balanceCurrency: "USD", spentCycle: 10, spentRate: 10, rateDays: 10);

        f.Verdict.Should().NotBe(PlanVerdicts.CurrencyMismatch);
        f.Remaining.Should().Be(70);
        f.RemainingSource.Should().Be("balance");
    }

    // === Просрочка и непродление ===

    [Fact]
    public void Predict_ДатаОплатыПрошла_Просрочено_НеАвтоЗакрытие()
    {
        var today = new DateOnly(2026, 12, 3);
        var f = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 1)), today, null, null, null, null, 0);

        f.Verdict.Should().Be(PlanVerdicts.Overdue);
        f.EtaDate.Should().BeNull();
    }

    [Fact]
    public void Predict_БезАвтопродления_ДатаПрошла_НеПродлевается()
    {
        var today = new DateOnly(2026, 12, 3);
        var f = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 1), autoRenew: false), today, null, null, null, null, 0);

        f.Verdict.Should().Be(PlanVerdicts.NotRenewed);
    }

    [Fact]
    public void Predict_ДеньОплаты_Просрочено_ГраницаЦиклаЗамкнутаСлева()
    {
        // [start, end): today == end — цикл истёк целиком, план требует обновления в день
        // оплаты; «прошлый» статус начинается ровно на границе, а не после неё.
        var today = new DateOnly(2026, 12, 3);
        var f = PlanForecast.Predict(Plan(today), today, null, null, null, null, 0);

        f.Verdict.Should().Be(PlanVerdicts.Overdue);
        f.EtaDate.Should().BeNull();
    }

    // === Остаток: приоритет источников, без усреднений ===

    [Fact]
    public void ResolveRemaining_БалансВажнееРучногоИРасчётного()
    {
        var plan = Plan(new DateOnly(2026, 12, 15), limit: 100, remaining: 50);

        var byBalance = PlanForecast.ResolveRemaining(plan, balanceRemaining: 70, spentInCycle: 40);
        byBalance.Remaining.Should().Be(70);
        byBalance.Source.Should().Be("balance");

        var byManual = PlanForecast.ResolveRemaining(plan, balanceRemaining: null, spentInCycle: 40);
        byManual.Remaining.Should().Be(50);
        byManual.Source.Should().Be("manual");

        var noManual = Plan(new DateOnly(2026, 12, 15), limit: 100, remaining: null);
        var byComputed = PlanForecast.ResolveRemaining(noManual, balanceRemaining: null, spentInCycle: 40);
        byComputed.Remaining.Should().Be(60);
        byComputed.Source.Should().Be("computed");

        var none = PlanForecast.ResolveRemaining(noManual, null, null);
        none.Remaining.Should().BeNull();
        none.Source.Should().Be("");
    }

    [Fact]
    public void Predict_БалансаНетРучногоНетЛимитаНет_ОстатокНеизвестенИлиНетПрогноза()
    {
        var today = new DateOnly(2026, 12, 3);
        var noLimit = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 15), limit: null, remaining: 10),
            today, null, null, 5, 5, 10);
        noLimit.Verdict.Should().Be(PlanVerdicts.NoForecast);

        var noRemaining = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 15), limit: null, remaining: null),
            today, null, null, null, null, 0);
        noRemaining.Verdict.Should().Be(PlanVerdicts.RemainingUnknown);
    }

    [Fact]
    public void Predict_ВалютыБалансаИПланаРазошлись_ПрогнозаНет()
    {
        var today = new DateOnly(2026, 12, 3);
        var f = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 15), currency: "USD"),
            today, balanceRemaining: 70, balanceCurrency: "RUB", 10, 10, 10);

        f.Verdict.Should().Be(PlanVerdicts.CurrencyMismatch);
        f.Remaining.Should().BeNull(); // сумм нет, и вымышленных нет
    }

    // === Мало данных ===

    [Fact]
    public void Predict_МеньшеДвухДнейНаблюдения_МалоДанных()
    {
        var today = new DateOnly(2026, 12, 3);
        // Наблюдение 1 дня (<2) при полном цикле — вывод о сумме не делается.
        var f = PlanForecast.Predict(Plan(new DateOnly(2026, 12, 15)), today, 80, null, 10, 10, 1);

        f.Verdict.Should().Be(PlanVerdicts.InsufficientData);
        f.EtaDate.Should().BeNull();
    }

    [Fact]
    public void Predict_ЦиклМеньшеДвухДней_МалоДанных()
    {
        var today = new DateOnly(2026, 12, 3);
        // Недельный цикл только начался (оплата 9 дек. → старт 2 дек.): дней цикла прошло 1 —
        // предсказывать нечего.
        var f = PlanForecast.Predict(
            Plan(new DateOnly(2026, 12, 9), ProviderPlanPeriods.Week), today, 80, null, 10, 10, 10);

        f.Verdict.Should().Be(PlanVerdicts.InsufficientData);
    }

    // === Вердикты по темпу ===

    private static readonly DateOnly Today = new(2026, 12, 3);
    private static readonly DateOnly Pay = new(2026, 12, 15); // daysLeft = 12

    [Fact]
    public void Predict_РасходОкнаНеПодменяетРасходЦикла_ОстатокПоЦиклу_ТемпПоОкну() {
        // Лимит 100, расход цикла 40, расход окна 10 за 5 дней (вердикт F1 §4):
        // остаток = 100 − 40 = 60 (не 100 − 10 = 90), темп = 10/5 = 2/день.
        var f = PlanForecast.Predict(Plan(Pay), Today, null, null, 40, 10, 5);

        f.Remaining.Should().Be(60);
        f.RemainingSource.Should().Be("computed");
        f.RatePerDay.Should().Be(2.0);
        f.RateDays.Should().Be(5);
        // к оплате 60 − 2·12 = 36 из 100 → «неиспользованный лимит»
        f.RemainingAtPayment.Should().Be(36);
        f.UnusedShare.Should().BeApproximately(0.36, 1e-9);
        f.Verdict.Should().Be(PlanVerdicts.UnusedLimit);
    }

    [Fact]
    public void Predict_ТемпX10_КончитсяРаньшеОплаты_СДатой()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 30, null, 100, 100, 10); // rate=10/день

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(Today.AddDays(3)); // 30/10 = 3 дня
        f.RemainingAtPayment.Should().Be(-90);
    }

    [Fact]
    public void Predict_РовноДневнойТемп_ИсчерпаниеЗавтра()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 10, null, 100, 100, 10); // rate=10/день, остаток ровно сутки

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(Today.AddDays(1)); // floor(10/10)=1 — исчерпание завтра
    }

    [Fact]
    public void Predict_ОстатокМеньшеДневногоТемпа_ИсчерпаниеСегодня()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 5, null, 100, 100, 10); // rate=10, остаток полдня

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(Today); // ceil(0.5)=1, минус сутки за границыю — сегодня
    }

    [Fact]
    public void Predict_ХватитБезЗапаса_Впритык_БезДаты()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 125, null, 100, 100, 10); // к оплате ровно 5

        f.Verdict.Should().Be(PlanVerdicts.Tight);
        f.EtaDate.Should().BeNull();
        f.RemainingAtPayment.Should().Be(5);
    }

    [Fact]
    public void Predict_ОстанетсяМеньшеПятойЛимита_Хватит()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 139, null, 100, 100, 10); // к оплате 19 из 100 (19% < 20%)

        f.Verdict.Should().Be(PlanVerdicts.Ok);
        f.EtaDate.Should().BeNull(); // дата исчерпания дальше оплаты — не выдумываем
        f.UnusedShare.Should().BeApproximately(0.19, 1e-9);
    }

    [Fact]
    public void Predict_ОстанетсяЧетвертьЛимита_НеиспользованныйЛимит()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 150, null, 100, 100, 10); // к оплате 30 из 100

        f.Verdict.Should().Be(PlanVerdicts.UnusedLimit);
        f.UnusedShare.Should().BeApproximately(0.30, 1e-9);
    }

    [Fact]
    public void Predict_ТемпаНет_ДатуНеВыдумывает_Хватит()
    {
        // Наблюдение есть, расхода нет (rate=0) — остаток не тает; даты исчерпания нет.
        var f = PlanForecast.Predict(Plan(Pay), Today, 80, null, 0, 0, 10);

        f.Verdict.Should().Be(PlanVerdicts.Ok);
        f.EtaDate.Should().BeNull();
        f.RemainingAtPayment.Should().Be(80);
    }

    [Fact]
    public void Predict_ОстатокУжеНулевой_ИсчерпанСегодня()
    {
        var f = PlanForecast.Predict(Plan(Pay), Today, 0, null, 100, 100, 10);

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(Today);
    }

    // === Приёмочные примеры разреза d4041b9b §5: лимит 100, темп 10/день, 5 дней до оплаты ===

    private static readonly DateOnly AcceptToday = new(2026, 12, 10);
    private static readonly DateOnly AcceptPay = new(2026, 12, 15); // daysLeft = 5

    [Fact]
    public void Predict_Остаток70ПриТемпе10_ДвадцатьUSDНеиспользованногоЛимита() {
        var f = PlanForecast.Predict(Plan(AcceptPay, limit: 100), AcceptToday, balanceRemaining: 70, null,
            spentCycle: 30, spentRate: 30, rateDays: 3); // 10 USD/день

        f.Verdict.Should().Be(PlanVerdicts.UnusedLimit);
        f.RemainingAtPayment.Should().Be(20.0, "70 − 10·5");
        f.UnusedShare.Should().BeApproximately(0.20, 1e-9, "порог неиспользованного — ровно 20 %");
        f.EtaDate.Should().BeNull("до оплаты хватает — даты исчерпания нет");
    }

    [Fact]
    public void Predict_Остаток20ПриТемпе10_ИсчераниеДоОплаты_СДатой() {
        var f = PlanForecast.Predict(Plan(AcceptPay, limit: 100), AcceptToday, balanceRemaining: 20, null,
            spentCycle: 80, spentRate: 30, rateDays: 3);

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(AcceptToday.AddDays(2), "20 / 10 = два дня");
        f.RemainingAtPayment.Should().Be(-30.0);
    }

    [Fact]
    public void Predict_ТемпНулевойПриПолномНаблюдении_ДатыИсчерпанияНет() {
        var f = PlanForecast.Predict(Plan(AcceptPay, limit: 100), AcceptToday, balanceRemaining: 70, null,
            spentCycle: 30, spentRate: 0, rateDays: 3);

        f.Verdict.Should().Be(PlanVerdicts.Ok);
        f.EtaDate.Should().BeNull("при нулевом темпе остаток не тает — дату не выдумываем");
        f.RemainingAtPayment.Should().Be(70.0);
    }

    [Fact]
    public void Predict_ИнойДенежныйКошелёк_НеПодменяетОплаченныйПакет_СуммНет() {
        // Кошелёк провайдера в другой валюте — не остаток оплаченного пакета в USD:
        // ни взятой суммы, ни вымышленной (единицы и валюты не складываются).
        var f = PlanForecast.Predict(Plan(AcceptPay, limit: 100, currency: "USD"), AcceptToday,
            balanceRemaining: 70, balanceCurrency: "RUB", spentCycle: 30, spentRate: 30, rateDays: 3);

        f.Verdict.Should().Be(PlanVerdicts.CurrencyMismatch);
        f.Remaining.Should().BeNull();
        f.RemainingAtPayment.Should().BeNull();
        f.EtaDate.Should().BeNull();
    }

    // === Режим «по расходу»: цикла нет, только исчерпание ===

    // План режима «по расходу»: цикла нет, и лимит здесь — своего режима (UsageLimit):
    // лимита за периода у этого режима нет (вердикт F2 §2).
    private static ProviderPlan UsagePlan(
        DateOnly? limitFrom, double? limit = 100, double? remaining = null, DateOnly? remainingAsOf = null) => new()
    {
        Kind = ProviderPlanKinds.Provider,
        Key = "deepseek",
        Unit = ProviderPlanUnits.Money,
        Currency = "USD",
        UsageLimit = limit,
        LimitStartDate = limitFrom,
        Remaining = remaining,
        RemainingAsOf = remainingAsOf,
    };

    [Fact]
    public void PredictUsage_ЛимитМинусПокрытыйРасходСДатыНачала_ДатаБезСравненияСОплатой() {
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.PredictUsage(
            UsagePlan(limitFrom: today.AddDays(-10)), today, balanceRemaining: null, balanceCurrency: null,
            coveredSpend: 30, spentRate: 20, rateDays: 2, staleManualDays: 30);

        f.RemainingSource.Should().Be("computed");
        f.Remaining.Should().Be(70.0);
        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(today.AddDays(7), "70 / 10 = семь дней, ни «до оплаты», ни просрочки здесь нет");
        f.DaysLeft.Should().Be(0, "цикла нет — «дней до оплаты» тоже нет");
    }

    [Fact]
    public void PredictUsage_ПросроченныйСнимок_НеИсточникОстатка_ДатыНет() {
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.PredictUsage(
            UsagePlan(limitFrom: today.AddDays(-60), remaining: 20, remainingAsOf: today.AddDays(-40)),
            today, null, null, coveredSpend: null, spentRate: 10, rateDays: 2, staleManualDays: 30);

        f.RemainingSource.Should().NotBe("manual", "снимок старше порога — не сегодняшний остаток");
        f.Remaining.Should().BeNull();
        f.EtaDate.Should().BeNull("от старой цифры как от сегодняшней не считаем");
    }

    [Fact]
    public void PredictUsage_СвежийСнимок_ИсточникManual_ИИспользуетсяКакЕсть() {
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.PredictUsage(
            UsagePlan(limitFrom: today.AddDays(-60), remaining: 20, remainingAsOf: today.AddDays(-2)),
            today, null, null, coveredSpend: null, spentRate: 20, rateDays: 2, staleManualDays: 30);

        f.RemainingSource.Should().Be("manual");
        f.Remaining.Should().Be(20.0);
        f.EtaDate.Should().Be(today.AddDays(2));
    }

    [Fact]
    public void PredictUsage_НулевойОстаток_ИсчерпанНезависимоОтТемпа() {
        var today = new DateOnly(2026, 12, 10);
        var f = PlanForecast.PredictUsage(UsagePlan(null), today, balanceRemaining: 0, balanceCurrency: "USD",
            coveredSpend: null, spentRate: null, rateDays: 0, staleManualDays: 30);

        f.Verdict.Should().Be(PlanVerdicts.ExhaustBeforePayment);
        f.EtaDate.Should().Be(today, "ноль — факт источника, а не вывод из темпа");
    }

    [Fact]
    public void PredictUsage_ТемпаНет_ДатыНет_НоОстатокПоказан() {
        var today = new DateOnly(2026, 12, 10);
        var noObservation = PlanForecast.PredictUsage(UsagePlan(null), today, 20.0, "USD",
            null, null, 0, 30);
        noObservation.Verdict.Should().Be(PlanVerdicts.InsufficientData);
        noObservation.EtaDate.Should().BeNull();
        noObservation.Remaining.Should().Be(20.0);

        var observedButZero = PlanForecast.PredictUsage(UsagePlan(null), today, 20.0, "USD",
            null, 0, 3, 30);
        observedButZero.Verdict.Should().Be(PlanVerdicts.NoForecast);
        observedButZero.EtaDate.Should().BeNull();
    }

    [Fact]
    public void PredictUsage_БезЦиклаНетНиПросрочкиНиНепродления_ДажеСПрошедшейДатой() {
        // Дата и период в плане режима расхода могут остаться от прежнего цикла — в этом
        // прогнозе они не участвуют вовсе: просрочки и «до оплаты» здесь нет.
        var today = new DateOnly(2026, 12, 10);
        var plan = UsagePlan(null, remaining: 20);
        typeof(ProviderPlan).GetProperty("NextPaymentDate")!.SetValue(plan, new DateOnly(2026, 12, 1));
        typeof(ProviderPlan).GetProperty("Period")!.SetValue(plan, ProviderPlanPeriods.Month);

        var f = PlanForecast.PredictUsage(plan, today, null, null, null, 10, 2, 30);
        f.Verdict.Should().NotBe(PlanVerdicts.Overdue);
        f.Verdict.Should().NotBe(PlanVerdicts.NotRenewed);
        f.DaysLeft.Should().Be(0);
    }

    [Fact]
    public void Predict_БезДатыИПериодаЦиклаНет_ПрогнозаЦиклаТожеНет() {
        // Цикловой прогноз не вызывается для бесциклового плана; если кто-то вызовет —
        // он не должен выдумать цикл из отсутствия даты.
        var plan = UsagePlan(null, remaining: 20);
        var f = PlanForecast.Predict(plan, new DateOnly(2026, 12, 10), null, null, null, null, 0);
        f.Verdict.Should().Be(PlanVerdicts.NoForecast);
        f.EtaDate.Should().BeNull();
    }

    // === Средняя утилизация квоты: отдельный показатель, свои пороги ===

    [Fact]
    public void QuotaAverage_МеньшеПятиДнейСнимков_МалоДанных()
    {
        var (verdict, avg) = PlanForecast.PredictQuotaAverage([0.9, 0.9], observedDays: 4);

        verdict.Should().Be(PlanVerdicts.QuotaInsufficient);
        avg.Should().BeNull();
    }

    [Fact]
    public void QuotaAverage_ПорогиВыше85ИНиже50_ИОжидаемаяМежду()
    {
        PlanForecast.PredictQuotaAverage([0.9, 0.92, 0.91], observedDays: 7)
            .AvgPct.Should().BeApproximately(91.0, 1e-6);
        PlanForecast.PredictQuotaAverage([0.9, 0.92, 0.91], observedDays: 7)
            .Verdict.Should().Be(PlanVerdicts.QuotaHigh);
        var low = PlanForecast.PredictQuotaAverage([0.3, 0.4, 0.3], observedDays: 7);
        low.Verdict.Should().Be(PlanVerdicts.QuotaLow);
        low.AvgPct.Should().BeApproximately(33.33, 0.01);
        PlanForecast.PredictQuotaAverage([0.5, 0.6, 0.55], observedDays: 7)
            .Verdict.Should().Be(PlanVerdicts.QuotaExpected);
        // Границы: ровно 50% и ровно 85% — «в пределах ожидаемого» (пороги строгие)
        PlanForecast.PredictQuotaAverage([0.5, 0.85], observedDays: 7)
            .Item1.Should().Be(PlanVerdicts.QuotaExpected);
    }
}
