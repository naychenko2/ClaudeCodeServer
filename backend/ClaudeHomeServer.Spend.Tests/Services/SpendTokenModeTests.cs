using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Llm;
using ClaudeHomeServer.Services.Spend;
using Moq;

namespace ClaudeHomeServer.Tests.Services;

// Единая формула веса токенов (SpendTokenWeight): эффективные = вход + запись кэша + выход,
// чтение кэша весит 0; разбор строкового режима и делегирование SpendCostTiers.WeightOf.
public class SpendTokenModeTests
{
    [Fact]
    public void Формула_ЭффективныйБезЧтенияКэша()
    {
        // Эффективный вес: чтение кэша (100) в расчёт не берётся.
        Assert.Equal(10 + 5 + 20, SpendTokenWeight.Effective(10, 5, 20));
        // Проекция: CacheRead обнулён, Total = сумма компонент.
        var projection = SpendTokenWeight.Project(SpendTokenMode.Effective, 10, 5, 100, 20);
        Assert.Equal(0, projection.CacheRead);
        Assert.Equal(10 + 5 + 20, projection.Total);
        // Сумма компонент всегда равна Total — контракт бюджетов.
        Assert.Equal(projection.Input + projection.Output + projection.CacheRead + projection.CacheCreation,
            projection.Total);
        // Полный режим: все токены, включая чтение кэша.
        var full = SpendTokenWeight.Project(SpendTokenMode.Full, 10, 5, 100, 20);
        Assert.Equal(135, full.Total);
        Assert.Equal(full.Input + full.Output + full.CacheRead + full.CacheCreation, full.Total);
    }

    [Fact]
    public void ЭффективныеНеБольшеПолных_НаОднихДанных()
    {
        // На одних и тех же числах эффективный вес никогда не превышает полный
        // (разница ровно чтение кэша, которое неотрицательно).
        var cases = new (long In, long Out, long CacheRead, long CacheCreation)[]
        {
            (10, 5, 100, 20),
            (0, 0, 0, 0),
            (7, 3, 0, 0),
            (1_000_000, 500_000, 9_000_000, 1_000),
        };
        foreach (var (input, output, cacheRead, cacheCreation) in cases)
        {
            var effective = SpendTokenWeight.Effective(input, output, cacheCreation);
            var full = SpendTokenWeight.Full(input, output, cacheRead, cacheCreation);
            Assert.True(effective <= full,
                $"эффективный {effective} больше полного {full} на ({input},{output},{cacheRead},{cacheCreation})");
        }
    }

    [Fact]
    public void Project_ОтрицательныеТокеныКлампятсяВНоль()
    {
        // Сбой CLI может дать отрицательные токены: Project клампит каждую компоненту в 0,
        // эффективный вес не превышает полный и сумма компонент равна Total.
        var projection = SpendTokenWeight.Project(SpendTokenMode.Effective, -10, 5, -100, 20);
        Assert.Equal(0, projection.Input);
        Assert.Equal(5, projection.Output);
        Assert.Equal(0, projection.CacheRead);
        Assert.Equal(20, projection.CacheCreation);
        Assert.Equal(25, projection.Total);

        var full = SpendTokenWeight.Project(SpendTokenMode.Full, -10, -5, -100, -20);
        Assert.Equal(0, full.Total);
        Assert.Equal(full.Input + full.Output + full.CacheRead + full.CacheCreation, full.Total);
    }

    [Fact]
    public void TryParse_РазборРежимаИДефолт()
    {
        Assert.True(SpendTokenModes.TryParse(SpendTokenModes.Full, out var full));
        Assert.Equal(SpendTokenMode.Full, full);
        Assert.True(SpendTokenModes.TryParse(SpendTokenModes.Effective, out var effective));
        Assert.Equal(SpendTokenMode.Effective, effective);
        // Пустая строка и null — не режимы: false, разобранное значение — дефолт full.
        Assert.False(SpendTokenModes.TryParse("", out var empty));
        Assert.Equal(SpendTokenMode.Full, empty);
        Assert.False(SpendTokenModes.TryParse(null, out var nothing));
        Assert.Equal(SpendTokenMode.Full, nothing);
        // Обрезка и другой регистр — тоже не режимы (ключи строгие, ordinal).
        Assert.False(SpendTokenModes.TryParse("eff", out var shortKey));
        Assert.Equal(SpendTokenMode.Full, shortKey);
        Assert.False(SpendTokenModes.TryParse("Effective", out var upperKey));
        Assert.Equal(SpendTokenMode.Full, upperKey);
        Assert.False(SpendTokenModes.TryParse("bogus", out var unknown));
        Assert.Equal(SpendTokenMode.Full, unknown);
    }

    [Fact]
    public void WeightOf_ДелегируетИЧислоНеМеняется()
    {
        // SpendCostTiers.WeightOf переведён на Core-формулу делегированием: числа прежние.
        Assert.Equal(31700, SpendTokenWeight.Full(1000, 200, 30000, 500));
        Assert.Equal(31700, SpendCostTiers.WeightOf(1000, 200, 30000, 500));
        Assert.Equal(SpendTokenWeight.Full(10, 5, 100, 20), SpendCostTiers.WeightOf(10, 5, 100, 20));
        Assert.Equal(0, SpendCostTiers.WeightOf(0, 0, 0, 0));
    }
}

// Второй класс ниже — сторож-тесты инвариантов И2–И7, И9, И10 режима токенов:
// сходимость проекции и агрегатов в обоих режимах, порядок по эффективному весу и полнота
// чисел вне раздела аналитики. Стоят поверх настоящего SpendStore — проверяют конечный
// ответ сервиса, а не только формулу.
public class SpendTokenModeAnalyticsTests : IDisposable
{
    private readonly string _dir = Path.Combine(Path.GetTempPath(),
        "spend-token-mode-" + Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        try { Directory.Delete(_dir, recursive: true); } catch { }
    }

    private SpendStore NewStore(int detailDays = 30) => new(_dir, detailDays);

    // Сервис аналитики с пустыми реестрами: имена разрезов инвариантам не важны.
    private static SpendAnalyticsService NewAnalytics(SpendStore store)
    {
        var sessions = new Mock<ISessionDirectory>();
        sessions.Setup(s => s.GetById(It.IsAny<string>())).Returns((Session?)null);
        var projects = new Mock<IProjectManager>();
        projects.Setup(p => p.GetById(It.IsAny<string>())).Returns((Project?)null);
        var tasks = new Mock<ITaskLookup>();
        tasks.Setup(t => t.GetById(It.IsAny<string>())).Returns((TaskItem?)null);
        var personas = new Mock<IPersonaLookup>();
        personas.Setup(p => p.GetByIdInternal(It.IsAny<string>())).Returns((Persona?)null);
        var users = new Mock<IUserStore>();
        users.Setup(u => u.GetById(It.IsAny<string>())).Returns((User?)null);
        var llm = new Mock<IModelResolver>();
        llm.Setup(l => l.ResolveModelOrDefault(It.IsAny<string?>(), It.IsAny<string?>()))
            .Returns((string? model, string? provider) => model ?? $"{provider}-default");
        return new SpendAnalyticsService(store, sessions.Object, projects.Object, tasks.Object,
            personas.Object, users.Object, llm.Object);
    }

    private static SpendRecord Rec(DateTime ts, string owner = "u1", string? project = "p1",
        string? session = "s1", string? task = null, string? persona = null,
        string provider = "claude", string? model = "opus", string source = SpendSources.ChatTurn,
        long input = 10, long output = 5, long cacheRead = 100, long cacheCreation = 20,
        int generations = 0, double? cost = null, double? rub = null, string? id = null,
        long? turnApiMs = null) => new()
        {
            Id = id ?? Guid.NewGuid().ToString("N"),
            Timestamp = ts,
            OwnerId = owner,
            ProjectId = project,
            SessionId = session,
            TaskId = task,
            PersonaId = persona,
            Provider = provider,
            Model = model,
            Source = source,
            InputTokens = input,
            OutputTokens = output,
            CacheReadTokens = cacheRead,
            CacheCreationTokens = cacheCreation,
            Generations = generations,
            CostUsd = cost,
            CostRub = rub,
            TurnApiMs = turnApiMs,
        };

    private static readonly SpendTokenMode[] BothModes = [SpendTokenMode.Full, SpendTokenMode.Effective];

    // --- И2. Компоненты проекции всегда сходятся с итогом в ОБОИХ режимах ---

    [Fact]
    public void Проекция_КомпонентыСходятсяСИтогом_ВОбоихРежимах()
    {
        var store = NewStore();
        store.Record(Rec(DateTime.UtcNow));
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(DateTime.UtcNow);

        foreach (var mode in BothModes)
        {
            var overview = analytics.Overview(day, day, new SpendFilter(TokenMode: mode), true, null);
            var tokens = overview.Totals;
            Assert.Equal(tokens.Input + tokens.Output + tokens.CacheRead + tokens.CacheCreation, tokens.Total);
            // Топ-ход несёт ту же проекцию, что и сводка.
            var top = Assert.Single(overview.TopTurns);
            Assert.Equal(top.Tokens.Input + top.Tokens.Output + top.Tokens.CacheRead + top.Tokens.CacheCreation,
                top.Tokens.Total);
            // В эффективном режиме чтение кэша обнулено, в полном — входит в вес.
            if (mode == SpendTokenMode.Effective)
            {
                Assert.Equal(0, tokens.CacheRead);
                Assert.Equal(35, tokens.Total);
            }
            else
            {
                Assert.Equal(100, tokens.CacheRead);
                Assert.Equal(135, tokens.Total);
            }
        }
    }

    // --- И4. Сумма узлов КАЖДОГО уровня pivot равна итогу обзора; карточки (top-8) — нет ---

    [Fact]
    public void Overview_И_Pivot_СуммыРазрезовРавныИтогу()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        // Больше восьми проектов: top-8 карточек намеренно теряют хвост, pivot — нет.
        for (var i = 0; i < 10; i++)
            store.Record(Rec(ts, project: "p" + i, input: 10 + i));
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(ts);

        foreach (var mode in BothModes)
        {
            var overview = analytics.Overview(day, day, new SpendFilter(TokenMode: mode), true, null);
            foreach (var groupBy in SpendAnalyticsService.PivotLevels)
            {
                var nodes = analytics.Pivot(groupBy, day, day, new SpendFilter(TokenMode: mode));
                Assert.Equal(overview.Totals.Total, nodes.Sum(n => n.Tokens.Total));
            }

            // Нижняя граница разницы: pivot по проектам отдаёт все 10 узлов, карточка — 8.
            var projectNodes = analytics.Pivot("project", day, day, new SpendFilter(TokenMode: mode));
            Assert.Equal(10, projectNodes.Count);
            var cards = overview.Cards["projects"];
            Assert.Equal(8, cards.Count);
            Assert.True(cards.Sum(c => c.Tokens.Total) < overview.Totals.Total,
                "сумма top-8 карточек меньше итога — карточки не источник суммы И4");
        }
    }

    // --- И5. Свёрнутые дни дают те же числа, что детальные записи ---

    [Fact]
    public void ДневныеАгрегаты_СходятсяСДетальными()
    {
        var rolled = NewStore();
        var raw = new SpendStore(Path.Combine(_dir, "raw"), detailDays: 30);
        var oldDay = new DateTime(2026, 7, 5, 12, 0, 0, DateTimeKind.Utc);
        var edgeDay = new DateTime(2026, 7, 10, 12, 0, 0, DateTimeKind.Utc);

        foreach (var store in new[] { rolled, raw })
        {
            store.Record(Rec(oldDay));
            store.Record(Rec(oldDay, input: 20, output: 3, cacheRead: 50, cacheCreation: 4));
            store.Record(Rec(edgeDay));
        }

        rolled.RollupOlderThan(new DateOnly(2026, 7, 10));
        Assert.True(rolled.IsAggregated(new DateOnly(2026, 7, 5)), "старый день свёрнут");
        Assert.False(rolled.IsAggregated(new DateOnly(2026, 7, 10)), "день на границе детален");

        var rolledAnalytics = NewAnalytics(rolled);
        var rawAnalytics = NewAnalytics(raw);
        var from = new DateOnly(2026, 7, 5);
        var to = new DateOnly(2026, 7, 10);

        foreach (var mode in BothModes)
        {
            var a = rolledAnalytics.Overview(from, to, new SpendFilter(TokenMode: mode), true, null);
            var b = rawAnalytics.Overview(from, to, new SpendFilter(TokenMode: mode), true, null);
            Assert.Equal(b.Totals.Total, a.Totals.Total);
            Assert.Equal(b.ByDay.Select(d => d.Total), a.ByDay.Select(d => d.Total));
            // BySource — словарь на день; сравниваем пары ключ/значение, а не экземпляры словаря.
            foreach (var (dayA, dayB) in a.ByDay.Zip(b.ByDay))
                Assert.Equal(dayB.BySource.OrderBy(kv => kv.Key), dayA.BySource.OrderBy(kv => kv.Key));
            // Дневной агрегат — одна строка на составной ключ, с числом ходов и суммой.
            var oldDayRow = a.ByDay.Single(d => d.Date == "2026-07-05");
            var expected = mode == SpendTokenMode.Effective ? 35 + 27 : 135 + 77;
            Assert.Equal(expected, oldDayRow.Total);
            // Свёрнутый день несёт число ходов в агрегате: 2 старых + 1 на границе.
            Assert.Equal(3, a.Turns);
        }
    }

    // --- И6. BySource и ByTier дня сходятся с дневным итогом ---

    [Fact]
    public void ByDay_BySourceИByTier_СходятсяСДнём()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        store.Record(Rec(ts));
        store.Record(Rec(ts, source: SpendSources.Fal, model: null, input: 0, output: 0,
            cacheRead: 0, cacheCreation: 0, generations: 2));
        store.Record(Rec(ts, source: SpendSources.Tts, model: null, input: 0, output: 0,
            cacheRead: 0, cacheCreation: 0, generations: 1, rub: 3.0));
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(ts);

        foreach (var mode in BothModes)
        {
            var overview = analytics.Overview(day, day, new SpendFilter(TokenMode: mode), true, null);
            var dto = Assert.Single(overview.ByDay);
            Assert.Equal(dto.Total, dto.BySource.Values.Sum());
            Assert.Equal(dto.Total, dto.ByTier.Values.Sum());
            Assert.Equal(3, dto.ByTier.Count);
            Assert.Equal(overview.Totals.Total, dto.Total);
        }
    }

    // --- И7. Топы и соседи паспорта — по эффективному весу ---

    [Fact]
    public void Turns_Топы_И_Соседи_ПоЭффективномуВесу()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        // A: огромное чтение кэша — в полном весе первый, в эффективном последний.
        var a = Rec(ts.AddMinutes(-1), input: 10, output: 5, cacheRead: 1_000_000, cacheCreation: 0,
            id: "turn-a");
        // B: без кэша — в эффективном весе тяжелее A.
        var b = Rec(ts, input: 100, output: 5, cacheRead: 0, cacheCreation: 0, id: "turn-b");
        store.Record(a);
        store.Record(b);
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(ts);

        var full = analytics.Overview(day, day, new SpendFilter(TokenMode: SpendTokenMode.Full), true, null);
        var effective = analytics.Overview(day, day,
            new SpendFilter(TokenMode: SpendTokenMode.Effective), true, null);
        Assert.Equal("turn-a", full.TopTurns[0].Id);
        Assert.Equal("turn-b", effective.TopTurns[0].Id);

        var fullTurns = analytics.Turns(day, day, new SpendFilter(TokenMode: SpendTokenMode.Full),
            50, 0, null, null).Items;
        var effectiveTurns = analytics.Turns(day, day,
            new SpendFilter(TokenMode: SpendTokenMode.Effective), 50, 0, null, null).Items;
        Assert.Equal("turn-a", fullTurns[0].Id);
        Assert.Equal("turn-b", effectiveTurns[0].Id);

        // Соседи паспорта несут вес в режиме запроса: у A — 15, у B — 105.
        var passport = analytics.Passport("turn-a", "u1", false, SpendTokenMode.Effective);
        Assert.NotNull(passport);
        Assert.Equal(15, passport.Neighbors.Single(n => n.Id == "turn-a").Total);
        Assert.Equal(105, passport.Neighbors.Single(n => n.Id == "turn-b").Total);
    }

    // --- И9. Виджет, бейдж и расход фичи всегда полные (вне раздела аналитики) ---

    [Fact]
    public void WidgetБейджИРасходФичи_ВсегдаПолные()
    {
        var store = NewStore();
        store.Record(Rec(DateTime.UtcNow, task: "t1"));
        var analytics = NewAnalytics(store);

        // Режим в эти пути не передаётся вовсе: числа — полный вес (135).
        Assert.Equal(135, analytics.Widget("u1").Today.Total);
        Assert.Equal(135, analytics.Badge("s1").Total.Total);

        string[] unreliable = [];
        var feature = new SpendFeatureReader(store, unreliable);
        var totals = feature.Totals("u1", ["t1"], [], [], null);
        Assert.Equal(135, totals.InputTokens + totals.OutputTokens
            + totals.CacheReadTokens + totals.CacheCreationTokens);
        Assert.Equal(100, totals.CacheReadTokens);
    }

    // --- И9 (хвост R-Б5): answer-speed вне режима: числа — прямые поля записи,
    // сервис режима не принимает. Если в answer-speed заведут проекцию (параметр режима
    // или пересчёт чисел под ним), тест покраснеет. Ручка /api/spend/answer-speed
    // параметр tokens не принимает — сторож в SpendControllerTests.
    [Fact]
    public void AnswerSpeed_ВнеРежима_ЧислаПрямоИзЗаписи()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        // Огромное чтение кэша: в ответе идут сырые поля записи (выход и время API),
        // а не проекция под какой-либо режим.
        store.Record(Rec(ts, input: 10, output: 5, cacheRead: 1_000_000, cacheCreation: 20,
            turnApiMs: 1000));
        var llm = new Mock<IModelResolver>();
        llm.Setup(l => l.ResolveModelOrDefault(It.IsAny<string?>(), It.IsAny<string?>()))
            .Returns((string? model, string? provider) => model ?? $"{provider}-default");
        llm.Setup(l => l.IsLocal(It.IsAny<string?>())).Returns(false);

        var dto = new SpendAnswerSpeedService(store, llm.Object)
            .AnswerSpeed(ts.AddHours(-1), ts.AddHours(1));

        var row = Assert.Single(dto.Models);
        Assert.Equal(5, row.OutputTokens);
        Assert.Equal(1000, row.ApiMs);
        // Сервис режима не принимает: в сигнатуре AnswerSpeed нет параметра SpendTokenMode.
        Assert.DoesNotContain(typeof(SpendAnswerSpeedService).GetMethod("AnswerSpeed")!
            .GetParameters(), p => p.ParameterType == typeof(SpendTokenMode));
    }

    // --- R-Б4 п.6: доминирование ценового класса узла pivot считается по весу РЕЖИМА
    // (решение разреза §9.6): отдельного правила нет — слайсы уже спроецированы под режим,
    // TierOfGroup суммирует спроецированные веса (SpendAnalyticsService.TierOfGroup).
    [Fact]
    public void Pivot_ДоминированиеКлассаПоВесуРежима()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        // Одна модель у двух провайдеров: claude (дорого) с огромным чтением кэша
        // и minimax (дёшево) без кэша.
        store.Record(Rec(ts, provider: "claude", model: "shared",
            input: 10, output: 5, cacheRead: 1_000_000, cacheCreation: 20));
        store.Record(Rec(ts, provider: "minimax", model: "shared",
            input: 100, output: 50, cacheRead: 0, cacheCreation: 0));
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(ts);

        var full = Assert.Single(analytics.Pivot("model", day, day,
            new SpendFilter(TokenMode: SpendTokenMode.Full)));
        var effective = Assert.Single(analytics.Pivot("model", day, day,
            new SpendFilter(TokenMode: SpendTokenMode.Effective)));

        // Полный: вес claude 1 000 035 доминирует над 150 у minimax → дорого.
        Assert.Equal(SpendCostTiers.Expensive, full.Tier);
        // Эффективный: вес claude падает до 35, доминирует 150 у minimax → дёшево.
        Assert.Equal(SpendCostTiers.Cheap, effective.Tier);
    }

    // --- И10. Деньги, генерации и число ходов не зависят от режима ---

    [Fact]
    public void ДеньгиГенерацииИХоды_НеЗависитОтРежима()
    {
        var store = NewStore();
        var ts = DateTime.UtcNow;
        store.Record(Rec(ts, cost: 1.5));
        store.Record(Rec(ts, source: SpendSources.Fal, model: null, input: 0, output: 0,
            cacheRead: 0, cacheCreation: 0, generations: 2, cost: 0.25));
        store.Record(Rec(ts, source: SpendSources.Tts, model: null, input: 0, output: 0,
            cacheRead: 0, cacheCreation: 0, generations: 1, rub: 3.0));
        var analytics = NewAnalytics(store);
        var day = DateOnly.FromDateTime(ts);

        var full = analytics.Overview(day, day, new SpendFilter(TokenMode: SpendTokenMode.Full), true, null);
        var effective = analytics.Overview(day, day,
            new SpendFilter(TokenMode: SpendTokenMode.Effective), true, null);

        Assert.Equal(full.Turns, effective.Turns);
        Assert.Equal(full.FalGenerations, effective.FalGenerations);
        Assert.Equal(full.Rub, effective.Rub);
        Assert.Equal(full.ByDay[0].FalGenerations, effective.ByDay[0].FalGenerations);
        Assert.Equal(3, full.FalGenerations);
        Assert.Equal(3.0, full.Rub!.Total);
        // Токены — единственное, что меняет режим.
        Assert.NotEqual(full.Totals.Total, effective.Totals.Total);
    }
}
