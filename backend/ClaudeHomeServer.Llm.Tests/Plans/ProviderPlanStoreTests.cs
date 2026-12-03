using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm.Plans;
using FluentAssertions;
using Microsoft.Extensions.Configuration;

namespace ClaudeHomeServer.Tests.Plans;

// Стор планов: атомарный персист, оптимистическая конкуренция PUT (plan_conflict),
// close-period как read-modify-write под файловым замком (гонка двух действий),
// толерантность чтения (битая/неизвестная запись не роняет файл).
public class ProviderPlanStoreTests : IDisposable
{
    private readonly string _tempDir;

    public ProviderPlanStoreTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "plan_store_tests_" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempDir);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempDir)) Directory.Delete(_tempDir, recursive: true);
    }

    private IConfiguration Config() => new ConfigurationBuilder().AddInMemoryCollection(
        new Dictionary<string, string?> { ["DataPath"] = Path.Combine(_tempDir, "projects.json") }).Build();

    private ProviderPlanStore Store() => new(Config());

    private static ProviderPlan Plan(
        string key = "openrouter", DateOnly? nextPayment = null,
        string kind = ProviderPlanKinds.Provider, string period = ProviderPlanPeriods.Month,
        DateTime? updatedAt = null, double amount = 10,
        string unit = ProviderPlanUnits.Money, string? currency = "USD") => new()
    {
        Kind = kind,
        Key = key,
        Unit = unit,
        Currency = currency,
        Amount = amount,
        Period = period,
        NextPaymentDate = nextPayment ?? new DateOnly(2026, 12, 15),
        Limit = 100,
        UpdatedAt = updatedAt ?? new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
    };

    [Fact]
    public void Upsert_ПишетЧитаетЧерезДиск_ИОбновляетПоUpdatedAt()
    {
        var store = Store();
        var p = Plan();

        store.TryUpsert(p, expectedUpdatedAt: null, out var err).Should().BeTrue();
        err.Should().BeNull();

        // Перезапись существующего — только с его UpdatedAt (PUT)
        var edited = Plan(updatedAt: p.UpdatedAt.AddMinutes(1), amount: 20);
        store.TryUpsert(edited, p.UpdatedAt, out _).Should().BeTrue();

        // Новый стор читает файл с последней правкой
        var reloaded = Store();
        reloaded.Find(ProviderPlanKinds.Provider, "openrouter")!.Amount.Should().Be(20);
        reloaded.Find(ProviderPlanKinds.Provider, "openrouter")!.UpdatedAt.Should().Be(edited.UpdatedAt);
    }

    [Fact]
    public void Upsert_PUTСоСтарымUpdatedAt_PlanConflict_ФайлНеИзменён()
    {
        var store = Store();
        var p = Plan();
        store.TryUpsert(p, null, out _).Should().BeTrue();
        var filePath = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(filePath);

        var stale = Plan(updatedAt: p.UpdatedAt.AddMinutes(5), amount: 999);
        store.TryUpsert(stale, p.UpdatedAt.AddMinutes(-1), out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.ConflictError);

        store.Find(ProviderPlanKinds.Provider, "openrouter")!.Amount.Should().Be(10);
        File.ReadAllText(filePath).Should().Be(before);
    }

    [Fact]
    public void Upsert_НовыйПланПоЗанятомуКлючу_БезExpected_ТожеConflict()
    {
        var store = Store();
        store.TryUpsert(Plan(), null, out _).Should().BeTrue();

        store.TryUpsert(Plan(updatedAt: DateTime.UtcNow), expectedUpdatedAt: null, out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.ConflictError);
    }

    [Fact]
    public async Task ClosePeriod_ДваОднойВерсией_РовноОдинПроходит_ДатаПлюсОдинПериодОднаСтрока()
    {
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();

        // Два подтверждения одного уведомления из разных вкладок — с одной и той же
        // версией (финальный вердикт F1 §3). Под файловым замком второй читает уже
        // сдвинутый state: его версия не совпадает — plan_conflict без записи.
        // Итог детерминирован по составу: ровно один успех, дата +1 период, одна строка.
        var t1 = Task.Run(() => {
            var ok = store.TryClosePeriod(
                ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), 40.0, null, "ok", p.UpdatedAt, out var err);
            return (ok, err);
        });
        var t2 = Task.Run(() => {
            var ok = store.TryClosePeriod(
                ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), 50.0, null, "ok", p.UpdatedAt, out var err);
            return (ok, err);
        });
        var (ok1, err1) = await t1;
        var (ok2, err2) = await t2;

        new[] { ok1, ok2 }.Count(x => x).Should().Be(1);
        new[] { ok1, ok2 }.Count(x => !x).Should().Be(1);
        new[] { err1, err2 }.Where(e => e is not null).Should().BeEquivalentTo([ProviderPlanStore.ConflictError]);

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.ClosedPeriods.Should().HaveCount(1);
        // Дата сдвинута ровно на один период: 15 дек. → 15 янв.
        after.NextPaymentDate.Should().Be(new DateOnly(2027, 1, 15));
        after.ClosedPeriods![0].End.Should().Be(new DateOnly(2026, 12, 15));
    }

    [Fact]
    public void ClosePeriod_ИсторияСПотолком24_СтараяСтрокаУходит()
    {
        var store = Store();
        // 24 строки истории заводятся сразу (не 24 реальных close: после каждого close
        // версия обязана, а DateTime.UtcNow в плотном цикле может совпасть — не про
        // этот тест). Дальше — одна настоящая close поверх полного списка.
        var seeded = Plan(nextPayment: new DateOnly(2026, 12, 15), period: ProviderPlanPeriods.Week);
        var history = new List<ProviderClosedPeriod>();
        for (var i = 0; i < 24; i++)
            history.Add(new ProviderClosedPeriod {
                Start = new DateOnly(2026, 6, 2).AddDays(7 * i),
                End = new DateOnly(2026, 6, 9).AddDays(7 * i),
                Unit = ProviderPlanUnits.Money,
            });
        store.TryUpsert(new ProviderPlan {
            Kind = seeded.Kind, Key = seeded.Key, Unit = seeded.Unit, Currency = seeded.Currency,
            Amount = seeded.Amount, Period = seeded.Period, NextPaymentDate = seeded.NextPaymentDate,
            Limit = seeded.Limit, AutoRenew = seeded.AutoRenew,
            UpdatedAt = seeded.UpdatedAt, ClosedPeriods = history,
        }, null, out _).Should().BeTrue();

        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 12, 8),
            null, null, null, seeded.UpdatedAt, out _).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.ClosedPeriods.Should().HaveCount(24); // потолок MaxClosedPeriods
        after.ClosedPeriods![0].End.Should().Be(new DateOnly(2026, 6, 16)); // самая старая срезана
        after.ClosedPeriods![^1].End.Should().Be(new DateOnly(2026, 12, 15)); // новая — на месте, дата сдвинута на неделю
        after.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 22));
    }

    [Fact]
    public void ClosePeriod_НетПлана_БезВерсииИлиСтарыйUpdatedAt_ОтказБезПравкиФайла()
    {
        var store = Store();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "ghost", new DateOnly(2026, 12, 1), null, null, null, null, out var err1)
            .Should().BeFalse();
        err1.Should().Be("plan_not_found");

        var p = Plan();
        store.TryUpsert(p, null, out _).Should().BeTrue();
        var filePath = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(filePath);

        // Старая версия — конфликт (как было)
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), null, null, null,
            p.UpdatedAt.AddMinutes(-1), out var err2).Should().BeFalse();
        err2.Should().Be(ProviderPlanStore.ConflictError);

        // И без версии — тоже конфликт: close без версии подтверждает вслепую (вердикт F1 §3)
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15), null, null, null,
            null, out var err3).Should().BeFalse();
        err3.Should().Be(ProviderPlanStore.ConflictError);

        Store().Find(ProviderPlanKinds.Provider, "openrouter")!.ClosedPeriods.Should().BeEmpty();
        File.ReadAllText(filePath).Should().Be(before, "отказ — файл не тронут");
    }

    [Fact]
    public async Task ГонкаДвухUpsertРазныхКлючей_ОбаПланаВФайлеИВAll()
    {
        // Два параллельных писателя разных планов одного файла (два экземпляра стора —
        // самый жёсткий случай: их снимки в памяти не общие). Замок по пути файла, следующий
        // снимок читается под тем же замком — независимо от порядка в гонке, оба плана останутся.
        // С замком по ключу плана (мутация) второй писатель пишет свой старый снимок целиком
        // и затирает первый: в файле остаётся один план, а сумма снимков 1 — тест красный.
        var store1 = Store();
        var store2 = Store();

        var t1 = Task.Run(() => store1.TryUpsert(Plan(key: "openrouter"), null, out _));
        var t2 = Task.Run(() => store2.TryUpsert(Plan(key: "glm"), null, out _));
        (await t1).Should().BeTrue();
        (await t2).Should().BeTrue();

        var after = Store(); // чтение с диска — общая почва
        after.All.Select(p => p.Key).Should().BeEquivalentTo("openrouter", "glm");
        // Кто вошёл в гонку вторым, тот прочитал правку первого под замком: в его снимке оба
        // плана, у первого — только свой. Сумма детерминирована: 3.
        (store1.All.Count + store2.All.Count).Should().Be(3);
    }

    [Fact]
    public void Upsert_ПослеCloseПериода_ИсторияЦела_ИПравкаСуммыПрошла()
    {
        // Финальный вердикт F1 §2: close → правка суммы с актуальной версией.
        // PUT раньше заменял запись целиком и история исчезала; теперь она сохраняется
        // сервером под тем же файловым замком. Мутация «вместо existing.ClosedPeriods
        // подставить plan.ClosedPeriods» здесь краснеет (история пустеет).
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15),
            40.0, null, "ok", p.UpdatedAt, out _).Should().BeTrue();

        var afterClose = store.Find(ProviderPlanKinds.Provider, "openrouter")!;
        // Правка как с живого фронта: поля из свежего GET, сдвинутая дата — как есть
        var edited = Plan(updatedAt: afterClose.UpdatedAt, amount: 20, nextPayment: afterClose.NextPaymentDate);
        store.TryUpsert(edited, afterClose.UpdatedAt, out _).Should().BeTrue();

        var reloaded = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        reloaded.Amount.Should().Be(20, "поля правки применяются");
        reloaded.ClosedPeriods.Should().HaveCount(1, "история close-period не затёрта правкой");
        reloaded.ClosedPeriods![0].End.Should().Be(new DateOnly(2026, 12, 15));
        reloaded.NextPaymentDate.Should().Be(new DateOnly(2027, 1, 15), "сдвинутая дата правкой не откатывается");
    }

    [Fact]
    public void Upsert_БезРучногоОстатка_ПрежнийРучнойСохранён_ЯвныйПерезаписывает()
    {
        // Финальный вердикт F1 §2: ручной остаток — только явное значение. PUT суммы
        // без остатка не должен превращать расчётный Limit − spent в ручной: лимит 100,
        // ручной 50 → после правки суммы ручной остаётся 50. Мутация «Remaining =
        // plan.Remaining без ?? existing.Remaining» краснеет на Remaining.Should().Be(50).
        var store = Store();
        var p = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 10, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 100,
            Remaining = 50, RemainingAsOf = new DateOnly(2026, 12, 1),
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(p, null, out _).Should().BeTrue();

        var sumEdit = Plan(updatedAt: p.UpdatedAt.AddMinutes(1), amount: 20); // остатка нет — не заявляли
        store.TryUpsert(sumEdit, p.UpdatedAt, out _).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.Amount.Should().Be(20);
        after.Remaining.Should().Be(50, "несказанный ручной остаток сохраняется, а не становится расчётным 60");
        after.RemainingAsOf.Should().Be(new DateOnly(2026, 12, 1), "дата фиксации живёт со своим остатком");

        // Явный новый ручной — перезаписывает и значение, и дату
        var withManual = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 20, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 100,
            Remaining = 30, RemainingAsOf = new DateOnly(2026, 12, 2),
            UpdatedAt = sumEdit.UpdatedAt,
        };
        store.TryUpsert(withManual, sumEdit.UpdatedAt, out _).Should().BeTrue();
        var again = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        again.Remaining.Should().Be(30);
        again.RemainingAsOf.Should().Be(new DateOnly(2026, 12, 2));
    }

    [Fact]
    public void Upsert_СменаЕдиницыБезНовогоОстатка_ПрежнийСнят_ТаЖеЕдиницаЕгоХранит() {
        // Вердикт F2 §2: денежный «60» — не 60 токенов. Форма при смене единицы намеренно
        // чистит остаток (PlanEditorDialog) — PUT новой единицы без остатка снимает прежний
        // (пустое поле и «не трогали» — разные вещи). PUT той же единицы без остатка —
        // «не заявляли»: прежний ручной сохранён (вердикт F1 §2). Мутация «sameUnit ? … :»
        // в сторе краснеет на Remaining.Should().BeNull().
        var store = Store();
        var p = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 10, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 100,
            Remaining = 60, RemainingAsOf = new DateOnly(2026, 12, 1),
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(p, null, out _).Should().BeTrue();

        // Та же единица, остатка нет — не заявляли: значение и дата живы.
        var sameUnit = Plan(updatedAt: p.UpdatedAt.AddMinutes(1), amount: 20);
        store.TryUpsert(sameUnit, p.UpdatedAt, out _).Should().BeTrue();
        var kept = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        kept.Remaining.Should().Be(60);
        kept.RemainingAsOf.Should().Be(new DateOnly(2026, 12, 1));

        // Смена единицы на tokens без остатка — денежный остаток непереносим: null, и дата с ним.
        var toTokens = Plan(updatedAt: sameUnit.UpdatedAt.AddMinutes(1), unit: ProviderPlanUnits.Tokens, currency: null);
        store.TryUpsert(toTokens, sameUnit.UpdatedAt, out _).Should().BeTrue();
        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.Unit.Should().Be(ProviderPlanUnits.Tokens);
        after.Remaining.Should().BeNull("смена единицы без нового остатка — несовместный прежний снят");
        after.RemainingAsOf.Should().BeNull("дата фиксации живёт со своим остатком");
    }

    [Fact]
    public void TryDelete_БезВерсииИлиСоСтарой_КонфликтБезПравки_САктуальной_УдалёнСИсторией()
    {
        // Финальный вердикт F1 §3: клиент передаёт updatedAt, контроллер раньше его
        // игнорировал и сносил более новый план с историей. Теперь версия обязательна
        // под замком: нет/устаревшая — conflict, план и история не тронуты.
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15),
            40.0, null, "ok", p.UpdatedAt, out _).Should().BeTrue();
        var current = store.Find(ProviderPlanKinds.Provider, "openrouter")!;
        var filePath = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(filePath);

        store.TryDelete(ProviderPlanKinds.Provider, "openrouter", null, out var errNull).Should().BeFalse();
        errNull.Should().Be(ProviderPlanStore.ConflictError);
        store.TryDelete(ProviderPlanKinds.Provider, "openrouter", p.UpdatedAt, out var errStale).Should().BeFalse();
        errStale.Should().Be(ProviderPlanStore.ConflictError);
        File.ReadAllText(filePath).Should().Be(before, "отказ по версии — файл не тронут");

        store.TryDelete(ProviderPlanKinds.Provider, "openrouter", current.UpdatedAt, out _).Should().BeTrue();
        Store().All.Should().BeEmpty();
    }

    [Fact]
    public void TryUpsert_ДенежныйПланНевUSD_CurrencyMismatch_ФайлНеТронут()
    {
        var store = Store();
        var filePath = Path.Combine(_tempDir, "provider-plans.json");

        var rubles = Plan(key: "openrouter", currency: "RUB");
        store.TryUpsert(rubles, null, out var err).Should().BeFalse();
        err.Should().Be(ProviderPlanStore.CurrencyError);
        store.All.Should().BeEmpty();
        File.Exists(filePath).Should().BeFalse();

        // Не-денежный план валюты не требует: tokens без валюты пишется как есть
        store.TryUpsert(Plan(key: "glm", unit: ProviderPlanUnits.Tokens, currency: null),
            null, out var err2).Should().BeTrue();
        err2.Should().BeNull();

        // Money без валюты — тоже пишется: валюта не указана, но и не чужая (прогноз по
        // ручному остатку валивается). Отказываем только чужую валюту.
        store.TryUpsert(Plan(key: "nomoney-cur", currency: null), null, out var err3).Should().BeTrue();
        err3.Should().BeNull();
    }

    [Fact]
    public void СтарыйФорматБезНовыхПолей_Читается_ИЧтениеНичегоНеДописывает() {
        // Файл волны 1: дата и период есть, limitStartDate нет. Читается как есть;
        // миграции при старте нет — чтения не порождают записи (аддитивная схема).
        var ts = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).ToString("o");
        var json = $$"""
        [
            { "kind": "provider", "key": "openrouter", "unit": "money", "currency": "USD",
              "amount": 10, "period": "month", "nextPaymentDate": "2026-12-15", "limit": 100,
              "remaining": 50, "remainingAsOf": "2026-12-01", "updatedAt": "{{ts}}" }
        ]
        """;
        var path = Path.Combine(_tempDir, "provider-plans.json");
        File.WriteAllText(path, json);

        var plan = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        plan.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15));
        plan.Period.Should().Be(ProviderPlanPeriods.Month);
        plan.LimitStartDate.Should().BeNull();

        var reloaded = Store();
        reloaded.All.Should().ContainSingle();
        File.ReadAllText(path).Should().Be(json, "чтение не переписывает файл и не дописывает новых полей");
    }

    [Fact]
    public void ПланБезДатыИПериода_ПишетсяИЧитается_ПолупараОтвергнута_ЗакрытиеОтказано() {
        var store = Store();
        var usage = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "deepseek", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 100, LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(usage, null, out var err).Should().BeTrue();
        err.Should().BeNull();

        var after = Store().Find(ProviderPlanKinds.Provider, "deepseek")!;
        after.NextPaymentDate.Should().BeNull();
        after.Period.Should().BeNull();
        after.Amount.Should().Be(0);
        after.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1));

        // Половина пары — не «цикла нет», а неполный набор: синтетической даты или
        // «периода по умолчанию» здесь быть не может.
        var half = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "deepseek", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 100, Period = ProviderPlanPeriods.Month,
            UpdatedAt = after.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(half, after.UpdatedAt, out var errHalf).Should().BeFalse();
        errHalf.Should().Be("plan_invalid");

        // Закрыть период нечего: ни списания, ни сдвига даты.
        store.TryClosePeriod(ProviderPlanKinds.Provider, "deepseek", new DateOnly(2026, 11, 1),
            null, null, null, after.UpdatedAt, out var errClose).Should().BeFalse();
        errClose.Should().Be(ProviderPlanStore.NoCycleError);
        Store().Find(ProviderPlanKinds.Provider, "deepseek")!.ClosedPeriods.Should().BeEmpty();
    }

    [Fact]
    public void ВозвратКПрежнемуРежиму_УсловияОбехРежимовИИсторияЦела() {
        // Правка активного режима не трогает условия другого, возврат к прежним значениям
        // их восстанавливает, и ни одно поле не обнуляется и не придумывается; история
        // закрытых периодов жива в обе стороны (разрез d4041b9b §3).
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();
        store.TryClosePeriod(ProviderPlanKinds.Provider, "openrouter", new DateOnly(2026, 11, 15),
            40.0, null, "ok", p.UpdatedAt, out _).Should().BeTrue();
        var afterClose = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;

        var usageEdit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 100, LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = afterClose.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(usageEdit, afterClose.UpdatedAt, out _).Should().BeTrue();

        var back = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = afterClose.Amount, Period = afterClose.Period,
            NextPaymentDate = afterClose.NextPaymentDate, Limit = 100,
            UpdatedAt = Store().Find(ProviderPlanKinds.Provider, "openrouter")!.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(back, Store().Find(ProviderPlanKinds.Provider, "openrouter")!.UpdatedAt, out _).Should().BeTrue();

        var restored = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        restored.ClosedPeriods.Should().HaveCount(1, "история не потерялась ни в одну сторону");
        restored.NextPaymentDate.Should().Be(new DateOnly(2027, 1, 15));
        restored.Period.Should().Be(ProviderPlanPeriods.Month);
        restored.Amount.Should().Be(10);
        // Ни одно поле не обнулено и не придумано: дата начала отсчёта, записанная в режиме
        // расхода, остаётся хранённым условием другого режима (как и дата/период/сумма — их).
        restored.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1));
    }

    [Fact]
    public void ПравкаБезДатыИПериода_ПрежниеУсловияЦела_ИДатаОплатыНеДвигается() {
        // «При редактировании одного режима поля другого сохраняются под тем же ключом»:
        // правка режима расхода не несёт даты и периода — и не обнуляет их (разрез d4041b9b §3).
        var store = Store();
        var p = Plan(nextPayment: new DateOnly(2026, 12, 15));
        store.TryUpsert(p, null, out _).Should().BeTrue();

        var usageEdit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 100, LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = p.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(usageEdit, p.UpdatedAt, out _).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15), "сохранены, а не обнулены");
        after.Period.Should().Be(ProviderPlanPeriods.Month);
        after.Amount.Should().Be(10);
        after.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1), "новое поле применено");
    }

    [Fact]
    public void ПравкаРасхода_ЛимитВалютуАвтопродлениеПодпискиСохраняет_ЯвноеСнятиеЛимитаОстаетсяПравкойПодписки() {
        // M1 вердикта ревью Б2/Б3: форма расхода не несёт лимита за период, валюты и
        // автопродления — их отсутствие в теле не обнуляет и не включает хранимое (макет:
        // «При переходе на расход: … автопродление, лимит за период … сохранятся»;
        // «Условия подписки при правке расхода … не сбрасывать»). Мутация
        // «Limit = plan.Limit ?? existing.Limit» здесь краснеет на ЯВНОМ снятии: маркер
        // снятия (0) — действие режима подписки, и оно остаётся возможным.
        var store = Store();
        var p = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 20, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 100, AutoRenew = false,
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(p, null, out _).Should().BeTrue();

        // Правка расхода такой, какой её приносит форма: ни валюты, ни лимита, ни
        // автопродления, ни суммы — только дата начала отсчёта.
        var usageEdit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = p.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(usageEdit, p.UpdatedAt, out var err, ProviderBillingModels.Usage).Should().BeTrue();
        err.Should().BeNull();

        var after = Store().Find(ProviderPlanKinds.Provider, "glm")!;
        after.Limit.Should().Be(100, "лимит за период — условие неактивного режима, правкой расхода не обнуляется");
        after.Currency.Should().Be("USD", "валюта оплаченного цикла сохранена");
        after.AutoRenew.Should().BeFalse("решение «не продлевается» молча не включается");
        after.Amount.Should().Be(20);
        after.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15));
        after.Period.Should().Be(ProviderPlanPeriods.Month);
        after.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1), "поля активного режима применены");

        // Явное снятие лимита — отдельный сигнал: маркер стора (0), который ни одна форма
        // значением не присылает. Это действие режима подписки, а не «не сказали».
        var clearLimit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Amount = 20, Period = ProviderPlanPeriods.Month, NextPaymentDate = new DateOnly(2026, 12, 15),
            Limit = ProviderPlanStore.ClearLimit, AutoRenew = false,
            UpdatedAt = after.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(clearLimit, after.UpdatedAt, out var err2, ProviderBillingModels.Subscription).Should().BeTrue();
        err2.Should().BeNull();

        var cleared = Store().Find(ProviderPlanKinds.Provider, "glm")!;
        cleared.Limit.Should().BeNull("маркер 0 правки подписки — явное снятие");
        cleared.Currency.Should().Be("USD", "валюту явным снятием лимита не задевает");
        cleared.AutoRenew.Should().BeFalse();
        cleared.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1), "условие режима расхода живёт при правке подписки");
    }

    [Fact]
    public void ЛимитыДвухРежимовНеДелятОднуЗапись_ВозвратВПодпискуДаёт500АНе80() {
        // Контрольный сценарий вердикта F2 §2: лимит подписки 500 → в расходе сохранить лимит
        // 80 с датой начала → вернуться в подписку. На одной общей записи здесь остаётся 80:
        // форма подписки предзаполняется тем, что стор отдаёт, и приносит 80 обратно.
        // Мутация «Limit = MergeCondition(...) → plan.Limit ?? existing.Limit» краснеет на
        // inUsage.Limit = 500 (правка расхода заменяла бы условие подписки).
        var store = Store();
        var sub = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 20, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 500,
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(sub, null, out _, ProviderBillingModels.Subscription).Should().BeTrue();

        // Форма расхода двух лимитов не различает и несёт свой в общем поле запроса —
        // стор кладёт его в поле расхода, а не в лимит за периода.
        var usageEdit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 80, LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = sub.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(usageEdit, sub.UpdatedAt, out var err, ProviderBillingModels.Usage).Should().BeTrue();
        err.Should().BeNull();

        var inUsage = Store().Find(ProviderPlanKinds.Provider, "glm")!;
        inUsage.UsageLimit.Should().Be(80, "лимит расхода — своего режима поле");
        inUsage.Limit.Should().Be(500, "условие оплаченного цикла правкой расхода не заменяется");
        inUsage.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15), "и его дата — тоже");

        // Возврат в подписку: форма приносит то, что в плане и видно — 500.
        var back = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 20, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = inUsage.NextPaymentDate, Limit = 500,
            UpdatedAt = inUsage.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(back, inUsage.UpdatedAt, out _, ProviderBillingModels.Subscription).Should().BeTrue();

        var restored = Store().Find(ProviderPlanKinds.Provider, "glm")!;
        restored.Limit.Should().Be(500, "не 80: режимы не делят изменяемое поле");
        restored.UsageLimit.Should().Be(80, "обратное тоже: условие расхода живёт при правке подписки");
        restored.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1));
    }

    [Fact]
    public void СменаЕдиницыЛимитВНовуюШкалуНеПереносит_ТаЖеЕдиницаЕгоХранит() {
        // Вердикт F2 §2: форма при смене единицы чистит поле лимита (PlanEditorDialog.
        // changeUnit), а стор подставлял старое число: 100 USD становились 100 токенами.
        // Мутация «sameUnit» в MergeCondition (всегда true) краснеет на after.Limit = null.
        var store = Store();
        var money = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 10, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 100,
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(money, null, out _).Should().BeTrue();

        // Та же единица, лимита нет — «не сказали»: прежнее живо (вердикт F1 §2 не тронут).
        var sameUnit = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Money,
            Amount = 20, Period = ProviderPlanPeriods.Month, NextPaymentDate = new DateOnly(2026, 12, 15),
            UpdatedAt = money.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(sameUnit, money.UpdatedAt, out _).Should().BeTrue();
        Store().Find(ProviderPlanKinds.Provider, "openrouter")!.Limit.Should().Be(100);

        // Смена единицы без нового числа — несовместное в новую шкалу не переносится.
        var toTokens = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "openrouter", Unit = ProviderPlanUnits.Tokens,
            Amount = 20, Period = ProviderPlanPeriods.Month, NextPaymentDate = new DateOnly(2026, 12, 15),
            UpdatedAt = sameUnit.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(toTokens, sameUnit.UpdatedAt, out _).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "openrouter")!;
        after.Unit.Should().Be(ProviderPlanUnits.Tokens);
        after.Limit.Should().BeNull("100 USD — не 100 токенов: число в новую шкалу не переносится");
    }

    [Fact]
    public void ЯвноеСнятиеЛимитаРасходаКасаетсяТолькоЕго_ЛимитПодпискиИДатаНачальнойЖивы() {
        // Маркер 0 — действие того режима, чья форма несёт поле: снятие условия расхода не
        // снимает условие подписки, и наоборот. Мутация «clearUsageLimit → subscriptionForm»
        // краснеет на inUsage.Limit = 500.
        var store = Store();
        var seeded = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Amount = 20, Period = ProviderPlanPeriods.Month,
            NextPaymentDate = new DateOnly(2026, 12, 15), Limit = 500,
            UpdatedAt = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc),
        };
        store.TryUpsert(seeded, null, out _).Should().BeTrue();
        var withUsage = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", Limit = 80, LimitStartDate = new DateOnly(2026, 11, 1),
            UpdatedAt = seeded.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(withUsage, seeded.UpdatedAt, out _, ProviderBillingModels.Usage).Should().BeTrue();

        var clearUsage = new ProviderPlan {
            Kind = ProviderPlanKinds.Provider, Key = "glm", Unit = ProviderPlanUnits.Money,
            Currency = "USD", UsageLimit = ProviderPlanStore.ClearLimit,
            UpdatedAt = Store().Find(ProviderPlanKinds.Provider, "glm")!.UpdatedAt.AddMinutes(1),
        };
        store.TryUpsert(clearUsage, Store().Find(ProviderPlanKinds.Provider, "glm")!.UpdatedAt,
            out _, ProviderBillingModels.Usage).Should().BeTrue();

        var after = Store().Find(ProviderPlanKinds.Provider, "glm")!;
        after.UsageLimit.Should().BeNull("маркер 0 правки расхода — снятие своего условия");
        after.Limit.Should().Be(500, "условие другого режима не затронуто");
        after.NextPaymentDate.Should().Be(new DateOnly(2026, 12, 15));
    }

    [Fact]
    public void ПрежняяЗаписьБезЦикла_ЛимитЧитаетсяНовымПолем_ЛимитДатированнойНеТронут() {
        // Файл до разделения условий: режим расхода держал свой лимит в общем поле. Он
        // читается новым полем (файл при этом не переписывается); у датированной записи
        // лимит остаётся лимитом за периода.
        var ts = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).ToString("o");
        var path = Path.Combine(_tempDir, "provider-plans.json");
        var json = $$"""
        [
            { "kind": "provider", "key": "deepseek", "unit": "money", "amount": 0,
              "limit": 100, "limitStartDate": "2026-11-01", "updatedAt": "{{ts}}" },
            { "kind": "provider", "key": "openrouter", "unit": "money", "currency": "USD",
              "amount": 10, "period": "month", "nextPaymentDate": "2026-12-15", "limit": 500,
              "updatedAt": "{{ts}}" }
        ]
        """;
        File.WriteAllText(path, json);

        var store = Store();
        var usage = store.Find(ProviderPlanKinds.Provider, "deepseek")!;
        usage.UsageLimit.Should().Be(100, "запись без цикла не имеет периода, чей лимит она держала бы");
        usage.Limit.Should().BeNull();
        usage.LimitStartDate.Should().Be(new DateOnly(2026, 11, 1));
        store.Find(ProviderPlanKinds.Provider, "openrouter")!.Limit.Should().Be(500);
        store.Find(ProviderPlanKinds.Provider, "openrouter")!.UsageLimit.Should().BeNull();

        File.ReadAllText(path).Should().Be(json, "чтение не переписывает файл и не дописывает новых полей");
    }

    [Fact]
    public void БезМоделиИЦикла_ПравкаИСнятиеМеняютЛимитПрогноза() {
        File.WriteAllText(Path.Combine(_tempDir, "provider-plans.json"), """
            [{"kind":"provider","key":"glm","unit":"money","limit":100,"updatedAt":"2026-12-01T00:00:00Z"}]
            """);
        var store = Store();
        foreach (var limit in new[] { 200d, ProviderPlanStore.ClearLimit }) {
            var previous = store.All.Single();
            store.TryUpsert(new ProviderPlan {
                Kind = previous.Kind, Key = previous.Key, Unit = previous.Unit, Limit = limit,
                UpdatedAt = previous.UpdatedAt.AddMinutes(1),
            }, previous.UpdatedAt, out _).Should().BeTrue();
            double? expected = limit == ProviderPlanStore.ClearLimit ? null : limit;
            foreach (var plan in new[] { store.All.Single(), Store().All.Single() }) {
                var forecast = PlanForecast.PredictUsage(plan, new DateOnly(2026, 12, 1), null, null, 0, 10, 5, 30);
                forecast.Remaining.Should().Be(expected);
                plan.UsageLimit.Should().Be(expected);
                plan.Limit.Should().BeNull();
            }
        }
    }

    [Theory]
    [InlineData("put")]
    [InlineData("delete")]
    [InlineData("close")]
    public void ЗаписьПланаИНастройки_ОбаПорядкаБезЧастичнойЗаписи(string operation) {
        var plans = Store();
        var p = Plan();
        plans.TryUpsert(p, null, out _).Should().BeTrue();
        var billing = new ProviderBillingStore(Config());
        var writer = new ProviderBillingStore(Config());
        var v1 = p.UpdatedAt;
        ProviderBilling Setting(DateTime version, string model) => new() { Key = p.Key, UpdatedAt = version, Model = model };
        writer.TrySet(Setting(v1, ProviderBillingModels.Subscription), null, out _).Should().BeTrue();
        bool Write(ProviderPlanStore.PlanWriteGate gate, out string? error) => operation switch {
            "put" => plans.TryUpsert(Plan(amount: 25), v1, out error, modelGate: gate),
            "delete" => plans.TryDelete(p.Kind, p.Key, v1, out error, gate),
            _ => plans.TryClosePeriod(p.Kind, p.Key, p.NextPaymentDate!.Value.AddMonths(-1), 0, null, null, v1, out error, gate),
        };
        var path = Path.Combine(_tempDir, "provider-plans.json");
        var before = File.ReadAllText(path);
        // Настройку уже создал второй экземпляр стора; экран без версии устарел.
        Write(save => billing.WritePlanAtVersion(p.Key, null, save), out var conflict).Should().BeFalse();
        conflict.Should().Be(ProviderBillingStore.ConflictError);
        File.ReadAllText(path).Should().Be(before);

        // Теперь первым вошёл план. После сверки запускаем реального второго писателя.
        // Ждём не паузу, а одно из двух состояний: он встал на замке или уже закончил.
        using var started = new ManualResetEventSlim();
        string? observed = null;
        var thread = new Thread(() => {
            started.Set();
            if (writer.TrySet(Setting(v1.AddMinutes(1), ProviderBillingModels.Usage), v1, out _))
                observed = File.ReadAllText(path);
        }) { IsBackground = true };
        var bound = TimeSpan.FromSeconds(10);
        bool blocked = false;
        Write(save => billing.WritePlanAtVersion(p.Key, v1, () => {
            thread.Start();
            started.Wait(bound).Should().BeTrue();
            SpinWait.SpinUntil(() => !thread.IsAlive || thread.ThreadState.HasFlag(ThreadState.WaitSleepJoin), bound)
                .Should().BeTrue();
            blocked = thread.IsAlive;
            return save();
        }), out var error).Should().BeTrue();
        thread.Join(bound).Should().BeTrue();
        error.Should().BeNull();
        blocked.Should().BeTrue("смена настройки ждёт записи плана");
        observed.Should().NotBe(before).And.Be(File.ReadAllText(path), "после смены настройки план уже на диске");
    }

    [Fact]
    public void Load_НеизвестныйKindИлиБитаяЗапись_ПропускаютсяОстальныеЧитаются()
    {
        var ts = new DateTime(2026, 12, 1, 12, 0, 0, DateTimeKind.Utc).ToString("o");
        File.WriteAllText(Path.Combine(_tempDir, "provider-plans.json"), $$"""
        [
            { "kind": "provider", "key": "openrouter", "unit": "money", "currency": "USD",
              "amount": 10, "period": "month", "nextPaymentDate": "2026-12-15", "limit": 100, "updatedAt": "{{ts}}" },
            { "kind": "weird", "key": "ghost", "unit": "money", "period": "month",
              "nextPaymentDate": "2026-12-15", "updatedAt": "{{ts}}" },
            { "kind": "provider", "key": "broken", "unit": "money", "period": "month",
              "nextPaymentDate": { "not": "a date" }, "updatedAt": "{{ts}}" }
        ]
        """);

        var store = Store();

        // неизвестный kind — пропущена; битая запись — пропущена поэлементным разбором
        // JsonFileStore; здоровая — прочитана
        store.All.Should().ContainSingle().Which.Key.Should().Be("openrouter");
    }
}
