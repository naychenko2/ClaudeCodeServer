using ClaudeHomeServer.Models;
using ClaudeHomeServer.Services.Llm;

namespace ClaudeHomeServer.Services.Spend;

// SpendFilter — в Core (ClaudeHomeServer.Core/Services/Spend/ISpendAnalytics.cs) как
// parameter-тип ISpendAnalytics; локальная копия удалена.

// Унифицированная строка расчётов: детальная запись (Turns=1) либо дневной агрегат.
// Detailed=false — строка из свёрнутого дня, листьев-ходов под ней нет.
public sealed record SpendSlice(
    DateOnly Date, string OwnerId, string? ProjectId, string? SessionId, string? TaskId,
    string? PersonaId, string? ActorUserId, string Provider, string? Model, string Source,
    long Input, long Output, long CacheRead, long CacheCreation,
    double Cost, double Rub, int Generations, int Turns, bool Detailed,
    string Tier = "");

public sealed record SpendTokensDto(long Input, long Output, long CacheRead, long CacheCreation, long Total);

public sealed record SpendDayDto(string Date, bool Aggregated, long Total,
    Dictionary<string, long> BySource, int FalGenerations,
    Dictionary<string, long> ByTier);

public sealed record SpendCardRowDto(string Key, string? Name, string? Meta,
    SpendTokensDto Tokens, int Turns, int FalGenerations, string? Tier);

public sealed record SpendPivotNodeDto(string Key, string? Name, string? Meta,
    SpendTokensDto Tokens, int Turns, int FalGenerations, bool HasDetail, string? Tier);

public sealed record SpendTurnDto(string Id, DateTime Timestamp, string OwnerId, string? UserName,
    string? SessionId, string? ChatName, string? ProjectId, string? ProjectName,
    string? TaskId, string? TaskTitle, string? PersonaId, string? PersonaName,
    string Provider, string? Model, string Source, string? Label,
    SpendTokensDto Tokens, int Generations, long DurationMs, bool Own, string Tier);

public sealed record SpendTurnsPageDto(int Total, bool WindowClamped, IReadOnlyList<SpendTurnDto> Items);

public sealed record SpendNeighborDto(string Id, DateTime Timestamp, long Total);

public sealed record SpendPassportDto(SpendTurnDto Turn, IReadOnlyList<SpendNeighborDto> Neighbors);

public sealed record SpendOverviewDto(
    string From, string To, int DetailDays, string WindowStart, bool AllUsers,
    SpendTokensDto Totals, int Turns, int FalGenerations, SpendRubDto? Rub,
    IReadOnlyList<SpendDayDto> ByDay,
    Dictionary<string, IReadOnlyList<SpendCardRowDto>> Cards,
    IReadOnlyList<SpendTurnDto> TopTurns);

// SpendRubDto — в Core (ClaudeHomeServer.Core/Services/Spend/ISpendAnalytics.cs) как
// return-тип ISpendAnalytics.Rub; локальная копия удалена.

public sealed record SpendWidgetDto(SpendTokensDto Today, SpendTokensDto Week,
    int TodayTurns, int WeekTurns, int WeekFalGenerations, IReadOnlyList<SpendDayDto> ByDay);

public sealed record SpendBadgeDto(string SessionId, SpendTokensDto Total, int Turns,
    SpendTurnDto? LastTurn);

// Запросы аналитики расхода поверх SpendStore: обзор, pivot-узлы, листья-ходы, паспорт хода,
// виджет «Домой», бейдж чата. Имена разрезов резолвятся по живым реестрам (проект/чат/задача/
// персона/пользователь); удалённые сущности остаются строками с Name=null. Содержимое
// сообщений здесь не существует в принципе — храним и отдаём только метрики и названия.
//
// Этап 5, шаг 3: расход берёт у Llm только один метод (`ResolveModelOrDefault`)
// и идёт через узкий шов `IModelResolver` (Core). Раньше это была прямая ссылка
// на `LlmProviderRegistry`, и вертикаль не собиралась без ProjectReference на Llm.
public sealed class SpendAnalyticsService(SpendStore store, ISessionDirectory sessions,
    IProjectManager projects, ITaskLookup tasks, IPersonaLookup personas, IUserStore users,
    IModelResolver llmProviders) : ISpendAnalytics
{
    private const int CardLimit = 8;
    private const int TopTurnsLimit = 10;

    public SpendStore Store => store;

    // --- базовый слой: слайсы периода с фильтрами ---

    // Компоненты токенов записи под режим фильтра: в эффективном режиме чтение кэша
    // обнуляется (SpendTokenWeight.Project). Сумма компонент всегда равна весу строки,
    // поэтому все агрегаты ниже (Acc.Tokens, TotalOf, ByTierOf) подхватывают режим
    // автоматически — пересчитывать их не нужно.
    private static SpendTokenProjection Project(SpendRecord r, SpendTokenMode mode) =>
        SpendTokenWeight.Project(mode, r.InputTokens, r.OutputTokens,
            r.CacheReadTokens, r.CacheCreationTokens);

    private static SpendTokenProjection Project(DailySpendRow r, SpendTokenMode mode) =>
        SpendTokenWeight.Project(mode, r.InputTokens, r.OutputTokens,
            r.CacheReadTokens, r.CacheCreationTokens);

    // Вес записи под режим — для сортировок (топ ходов, turns?sort=tokens, соседи паспорта)
    private static long WeightOf(SpendRecord r, SpendTokenMode mode) => Project(r, mode).Total;

    public List<SpendSlice> Slices(DateOnly from, DateOnly to, SpendFilter f)
    {
        var result = new List<SpendSlice>();
        foreach (var r in store.DetailsBetween(from, to))
            if (Match(r, f))
            {
                var p = Project(r, f.TokenMode);
                result.Add(new SpendSlice(r.Date, r.OwnerId, r.ProjectId, r.SessionId, r.TaskId,
                    r.PersonaId, r.ActorUserId, r.Provider, ResolveModel(r.Model, r.Provider), r.Source,
                    p.Input, p.Output, p.CacheRead, p.CacheCreation,
                    r.CostUsd ?? 0, r.CostRub ?? 0, r.Generations, 1, Detailed: true,
                    Tier: SpendCostTiers.Of(r.Source, r.Provider, r.Model)));
            }
        foreach (var d in store.DailyBetween(from, to))
            if (Match(d, f) && DateOnly.TryParse(d.Date, out var date))
            {
                var p = Project(d, f.TokenMode);
                result.Add(new SpendSlice(date, d.OwnerId, d.ProjectId, d.SessionId, d.TaskId,
                    d.PersonaId, d.ActorUserId, d.Provider, ResolveModel(d.Model, d.Provider), d.Source,
                    p.Input, p.Output, p.CacheRead, p.CacheCreation,
                    d.CostUsd, d.CostRub, d.Generations, d.Turns, Detailed: false,
                    Tier: SpendCostTiers.Of(d.Source, d.Provider, d.Model)));
            }
        return result;
    }

    // Резолв модели для отображения/группировки: старые записи с пустой Model (собранные до
    // резолва в точке записи) на лету приводятся к дефолту подписки — иначе в pivot всплывёт
    // пустая группа, а фильтр по модели такие записи потеряет.
    private string ResolveModel(string? model, string provider) =>
        llmProviders.ResolveModelOrDefault(model, provider);

    private bool Match(SpendRecord r, SpendFilter f) =>
        (f.Owner is null || r.OwnerId == f.Owner)
        && (f.Project is null || (r.ProjectId ?? "") == f.Project)
        && (f.Chat is null || (r.SessionId ?? "") == f.Chat)
        && (f.Task is null || (r.TaskId ?? "") == f.Task)
        && (f.Persona is null || (r.PersonaId ?? "") == f.Persona)
        && (f.Provider is null || r.Provider == f.Provider)
        && (f.Model is null || ResolveModel(r.Model, r.Provider) == f.Model)
        && (f.Source is null || r.Source == f.Source)
        && (f.Me is null || Owns(r, f.Me))
        && (f.User is null || UserKey(r) == f.User);

    private bool Match(DailySpendRow r, SpendFilter f) =>
        (f.Owner is null || r.OwnerId == f.Owner)
        && (f.Project is null || (r.ProjectId ?? "") == f.Project)
        && (f.Chat is null || (r.SessionId ?? "") == f.Chat)
        && (f.Task is null || (r.TaskId ?? "") == f.Task)
        && (f.Persona is null || (r.PersonaId ?? "") == f.Persona)
        && (f.Provider is null || r.Provider == f.Provider)
        && (f.Model is null || ResolveModel(r.Model, r.Provider) == f.Model)
        && (f.Source is null || r.Source == f.Source)
        && (f.Me is null || Owns(r, f.Me))
        && (f.User is null || UserKey(r) == f.User);

    // «Своя запись» человека (S2a-6b): он её арендатор (свой проект, включая чужие ходы в
    // нём) или её актор (свой ход в чужом общем проекте). Записи без актора относятся
    // владельцу — тот же порядок «нет поля → владелец», что у SenderUserId в К4.
    private static bool Owns(SpendRecord r, string userId) =>
        r.OwnerId == userId || r.ActorUserId == userId;

    private static bool Owns(DailySpendRow r, string userId) =>
        r.OwnerId == userId || r.ActorUserId == userId;

    // Ключ оси «user»: актор, а без актора — владелец. Им же группировался этот уровень
    // до общих проектов (актора не было никогда) — поведение старых записей не меняется.
    private static string UserKey(SpendRecord r) => r.ActorUserId ?? r.OwnerId;

    private static string UserKey(DailySpendRow r) => r.ActorUserId ?? r.OwnerId;

    // --- обзор ---

    public SpendOverviewDto Overview(DateOnly from, DateOnly to, SpendFilter f, bool allUsers,
        string? currentUserId)
    {
        var slices = Slices(from, to, f);
        var acc = new Acc();
        foreach (var s in slices) acc.Add(s);

        // Полный ряд дней от from до to — фронту не нужно достраивать нули и границы
        var byDay = new List<SpendDayDto>();
        var perDay = slices.GroupBy(s => s.Date).ToDictionary(g => g.Key, g => g.ToList());
        for (var d = from; d <= to; d = d.AddDays(1))
        {
            var day = perDay.GetValueOrDefault(d) ?? [];
            var bySource = day.GroupBy(s => s.Source)
                .ToDictionary(g => g.Key, g => g.Sum(TotalOf));
            byDay.Add(new SpendDayDto(d.ToString("yyyy-MM-dd"),
                store.IsAggregated(d), day.Sum(TotalOf), bySource, day.Sum(s => s.Generations),
                ByTierOf(day)));
        }

        var cards = new Dictionary<string, IReadOnlyList<SpendCardRowDto>>();
        if (allUsers) cards["users"] = Card(slices, "user");
        cards["projects"] = Card(slices, "project");
        cards["models"] = Card(slices, "model");
        cards["chats"] = Card(slices, "chat");
        cards["personas"] = Card(slices, "persona");
        cards["sources"] = Card(slices, "source");
        cards["providers"] = Card(slices, "provider");

        // own — от текущего пользователя, а не от фильтра среза: у админа в scope=all
        // f.Owner пуст, а при сужении user=X равен чужому владельцу (ревью Глеба, major-2)
        var topTurns = store.DetailsBetween(from, to)
            .Where(r => Match(r, f) && !SpendSources.IsTokenless(r.Source))
            .OrderByDescending(r => WeightOf(r, f.TokenMode))
            .Take(TopTurnsLimit)
            .Select(r => ToTurnDto(r, currentUserId, f.TokenMode))
            .ToList();

        return new SpendOverviewDto(
            from.ToString("yyyy-MM-dd"), to.ToString("yyyy-MM-dd"),
            store.DetailDays, store.WindowStart.ToString("yyyy-MM-dd"), allUsers,
            acc.Tokens(), acc.Turns, acc.Generations, RubOf(slices), byDay, cards, topTurns);
    }

    // Рублёвый расход периода (сервисы Яндекса) — для раздела денег Yandex Cloud: там он
    // нужен отдельно от обзора, потому что Billing API разбивку по услугам не отдаёт.
    public SpendRubDto? Rub(DateOnly from, DateOnly to, SpendFilter f) => RubOf(Slices(from, to, f));

    // Рублёвый итог среза; ноль трат — null, чтобы UI не рисовал пустую строку «0 ₽»
    private static SpendRubDto? RubOf(IEnumerable<SpendSlice> slices)
    {
        double total = 0;
        var requests = 0;
        foreach (var s in slices.Where(s => s.Source == SpendSources.Tts))
        {
            total += s.Rub;
            requests += s.Generations;
        }
        return requests == 0 ? null : new SpendRubDto(Math.Round(total, 2), requests);
    }

    private IReadOnlyList<SpendCardRowDto> Card(List<SpendSlice> slices, string groupBy) =>
        GroupNodes(slices, groupBy)
            .Take(CardLimit)
            .Select(n => new SpendCardRowDto(n.Key, n.Name, n.Meta, n.Tokens, n.Turns, n.FalGenerations, n.Tier))
            .ToList();

    // Суммы токенов дня по ценовым классам. Ключи всегда полные (free/cheap/expensive):
    // нулевой класс — это ноль, а не отсутствие ключа, иначе фронт различал бы «нет трат»
    // и «траты нулевого класса» по-разному.
    internal static Dictionary<string, long> ByTierOf(IEnumerable<SpendSlice> day)
    {
        var byTier = new Dictionary<string, long>
        {
            [SpendCostTiers.Free] = 0,
            [SpendCostTiers.Cheap] = 0,
            [SpendCostTiers.Expensive] = 0,
        };
        foreach (var s in day)
        {
            // Фолбэк на SliceTier обязателен: слайс с пустым Tier (Tier по умолчанию "") иначе
            // дал бы ЧЕТВЁРТЫЙ ключ "" в ByTier — контракт «три ключа» ломался бы, а сумма ключей
            // разошлась бы с дневным Total (фронт часть токенов потерял бы).
            var tier = SliceTier(s);
            byTier[tier] = byTier.GetValueOrDefault(tier) + TotalOf(s);
        }
        return byTier;
    }

    // --- pivot ---

    public static readonly string[] PivotLevels =
        ["user", "project", "chat", "task", "persona", "provider", "model", "source"];

    public IReadOnlyList<SpendPivotNodeDto> Pivot(string groupBy, DateOnly from, DateOnly to, SpendFilter f) =>
        GroupNodes(Slices(from, to, f), groupBy);

    private List<SpendPivotNodeDto> GroupNodes(List<SpendSlice> slices, string groupBy) =>
        GroupRaw(slices, groupBy)
            .Select(n =>
            {
                var (name, meta) = ResolveName(groupBy, n.Key);
                return new SpendPivotNodeDto(n.Key, name, meta, n.Tokens, n.Turns, n.FalGenerations, n.HasDetail, n.Tier);
            })
            .ToList();

    // Чистая группировка слайсов по разрезу (без резолва имён) — ядро pivot, тестируется отдельно
    internal static List<SpendPivotNodeDto> GroupRaw(List<SpendSlice> slices, string groupBy)
    {
        var nodes = new List<SpendPivotNodeDto>();
        foreach (var g in slices.GroupBy(s => KeyOf(s, groupBy)))
        {
            var acc = new Acc();
            var hasDetail = false;
            foreach (var s in g)
            {
                acc.Add(s);
                hasDetail |= s.Detailed;
            }
            nodes.Add(new SpendPivotNodeDto(g.Key, null, null, acc.Tokens(), acc.Turns, acc.Generations,
                hasDetail, TierOfGroup(g, groupBy)));
        }
        return [.. nodes.OrderByDescending(n => n.Tokens.Total + n.FalGenerations)];
    }

    // Класс узла заполняется только для разрезов «провайдер» и «модель»: у них есть
    // источник траты, из которого класс и считается. Остальные разрезы (пользователь,
    // проект, чат, задача, персона, источник) — это разрезы по ЧЕМУ, а не по чему тратили,
    // поэтому класс у них не заполняется.
    //
    // В группе могут смешаться классы (одна модель у нескольких провайдеров, чужие записи):
    // класс узла — класс с наибольшей суммой токенов (SpendCostTiers.Dominant), при равенстве —
    // более дорогой. Один процент записей другого класса строку не перекрашивает.
    private static string? TierOfGroup(IEnumerable<SpendSlice> group, string groupBy)
    {
        if (!SpendCostTiers.AxisHasTier(groupBy)) return null;
        var byTier = new Dictionary<string, long>();
        foreach (var s in group)
        {
            var t = SliceTier(s);
            byTier[t] = byTier.GetValueOrDefault(t) + TotalOf(s);
        }
        return SpendCostTiers.Dominant(byTier);
    }

    // Класс слайса: поле Tier заполняется в Slices() (там есть source/provider/model),
    // а у слайсов, собранных руками в тестах, — считаем из полей среза тем же правилом.
    // Пустое (или незнакомое) значение Tier — не класс: считаем по правилу, иначе в ByTier
    // появился бы лишний ключ.
    private static string SliceTier(SpendSlice s) =>
        s.Tier is SpendCostTiers.Free or SpendCostTiers.Cheap or SpendCostTiers.Expensive
            ? s.Tier
            : SpendCostTiers.Of(s.Source, s.Provider, s.Model);

    private static string KeyOf(SpendSlice s, string groupBy) => groupBy switch
    {
        // Актор, а без актора — владелец (S2a-6b): разбивка «пользователь» для владельца
        // общего проекта даёт его участников; старые записи (актора нет) остаются владельцу.
        "user" => s.ActorUserId ?? s.OwnerId,
        "project" => s.ProjectId ?? "",
        "chat" => s.SessionId ?? "",
        "task" => s.TaskId ?? "",
        "persona" => s.PersonaId ?? "",
        "provider" => s.Provider,
        "model" => s.Model ?? "",
        "source" => s.Source,
        _ => throw new ArgumentException($"Неизвестный разрез: {groupBy}"),
    };

    // Название узла по живым реестрам; удалённые сущности — Name=null (фронт покажет
    // «удалено»). Meta — вспомогательный контекст узла (провайдер модели, тип чата и т.п.)
    private (string? Name, string? Meta) ResolveName(string groupBy, string key) => groupBy switch
    {
        "user" => (key.Length == 0 ? "Система" : users.GetById(key)?.Username, null),
        "project" => (key.Length == 0 ? "Вне проектов" : projects.GetById(key)?.Name, null),
        "chat" => ChatName(key),
        "task" => TaskName(key),
        "persona" => key.Length == 0 ? ("Без персоны", null) : PersonaName(key),
        // Пустого ключа модели больше не бывает (Slices резолвит дефолт), но на случай
        // стороннего вызова GroupRaw с сырым null — честный технический fallback.
        "model" => (key.Length == 0 ? "Неизвестная модель" : key, null),
        _ => (key, null),
    };

    private (string? Name, string? Meta) ChatName(string sessionId)
    {
        if (sessionId.Length == 0) return ("Фоновые вызовы", null);
        var s = sessions.GetById(sessionId);
        if (s is null) return (null, null);
        var kind = s.TaskId is not null ? "task" : "chat";
        var name = s.Name;
        if (string.IsNullOrWhiteSpace(name) && s.TaskId is not null)
            name = tasks.GetById(s.TaskId)?.Title;
        return (string.IsNullOrWhiteSpace(name) ? "Без названия" : name, kind);
    }

    // Имя узла разреза «задача». Пустой ключ — расход вне задач (обычные чаты и фон):
    // он есть почти всегда и должен читаться как осмысленная строка, а не «—».
    // Удалённая задача — Name=null, фронт покажет «удалено» (как у прочих разрезов).
    private (string? Name, string? Meta) TaskName(string taskId)
    {
        if (taskId.Length == 0) return ("Вне задач", null);
        var t = tasks.GetById(taskId);
        if (t is null) return (null, null);
        return (string.IsNullOrWhiteSpace(t.Title) ? "Без названия" : t.Title, null);
    }

    private (string? Name, string? Meta) PersonaName(string personaId)
    {
        var p = personas.GetByIdInternal(personaId);
        return p is null ? (null, null) : ($"{p.Role} ({p.Name})".Trim(), null);
    }

    // --- листья-ходы (только детальное окно) ---

    public SpendTurnsPageDto Turns(DateOnly from, DateOnly to, SpendFilter f,
        int limit, int offset, string? sort, string? currentUserId)
    {
        // Ходы существуют только в несвёрнутых днях; запрос за более ранний период честно
        // помечается WindowClamped — но только если за окном есть строки именно этого среза,
        // иначе плашка «часть ходов старше окна» показалась бы срезу, у которого за окном
        // пусто (ревью Глеба, minor-3)
        var clamped = store.DailyBetween(from, to).Any(d => Match(d, f));
        var items = store.DetailsBetween(from, to).Where(r => Match(r, f));
        items = sort == "time"
            ? items.OrderByDescending(r => r.Timestamp)
            : items.OrderByDescending(r => WeightOf(r, f.TokenMode));
        var list = items.ToList();
        var page = list.Skip(offset).Take(limit)
            .Select(r => ToTurnDto(r, currentUserId, f.TokenMode))
            .ToList();
        return new SpendTurnsPageDto(list.Count, clamped, page);
    }

    public SpendPassportDto? Passport(string id, string? currentUserId, bool isAdmin,
        SpendTokenMode mode = SpendTokenMode.Full)
    {
        var r = store.FindTurn(id);
        if (r is null) return null;
        // Свой ход — по тем же правам, что и список (S2a-6b): арендатор или актор
        if (!isAdmin && (currentUserId is null || !Owns(r, currentUserId))) return null;

        var neighbors = new List<SpendNeighborDto>();
        if (r.SessionId is not null)
            neighbors = store.DetailsBetween(store.WindowStart, DateOnly.FromDateTime(DateTime.UtcNow))
                .Where(x => x.SessionId == r.SessionId && x.Source == r.Source)
                .OrderBy(x => x.Timestamp)
                .Select(x => new SpendNeighborDto(x.Id, x.Timestamp, WeightOf(x, mode)))
                .ToList();
        return new SpendPassportDto(ToTurnDto(r, currentUserId, mode), neighbors);
    }

    // --- виджет «Домой» и бейдж чата ---

    public SpendWidgetDto Widget(string userId)
    {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var weekAgo = today.AddDays(-6);
        // «Свои» записи (S2a-6b): свои проекты и свои ходы в чужих общих проектах
        var f = new SpendFilter(Me: userId);
        var slices = Slices(weekAgo, today, f);

        var todayAcc = new Acc();
        var weekAcc = new Acc();
        var byDay = new List<SpendDayDto>();
        var perDay = slices.GroupBy(s => s.Date).ToDictionary(g => g.Key, g => g.ToList());
        for (var d = weekAgo; d <= today; d = d.AddDays(1))
        {
            var day = perDay.GetValueOrDefault(d) ?? [];
            foreach (var s in day)
            {
                weekAcc.Add(s);
                if (d == today) todayAcc.Add(s);
            }
            byDay.Add(new SpendDayDto(d.ToString("yyyy-MM-dd"), store.IsAggregated(d),
                day.Sum(TotalOf),
                day.GroupBy(s => s.Source).ToDictionary(g => g.Key, g => g.Sum(TotalOf)),
                day.Sum(s => s.Generations),
                ByTierOf(day)));
        }
        return new SpendWidgetDto(todayAcc.Tokens(), weekAcc.Tokens(),
            todayAcc.Turns, weekAcc.Turns, weekAcc.Generations, byDay);
    }

    public SpendBadgeDto Badge(string sessionId)
    {
        var today = DateOnly.FromDateTime(DateTime.UtcNow);
        var f = new SpendFilter(Chat: sessionId);
        var acc = new Acc();
        foreach (var s in Slices(DateOnly.MinValue, today, f)) acc.Add(s);

        // «Последний ход» — именно ход: запись озвучки или генерации тут показала бы
        // «0 ткн · озвучка» вместо настоящего ответа и погасила бы признак бесплатной модели
        var last = store.DetailsBetween(store.WindowStart, today)
            .Where(r => r.SessionId == sessionId && !SpendSources.IsTokenless(r.Source))
            .OrderByDescending(r => r.Timestamp)
            .FirstOrDefault();
        // Бейдж — вне раздела «аналитика»: режим не передаётся, всегда полный вес
        return new SpendBadgeDto(sessionId, acc.Tokens(), acc.Turns,
            last is null ? null : ToTurnDto(last, currentUserId: null, SpendTokenMode.Full));
    }

    // --- общее ---

    // Формула веса — общая с разбивкой фичи (SpendCostTiers.WeightOf): класс строки в обоих API
    // считается по одной метрике токенов.
    private static long TotalOf(SpendSlice s) =>
        SpendCostTiers.WeightOf(s.Input, s.Output, s.CacheRead, s.CacheCreation);

    private SpendTurnDto ToTurnDto(SpendRecord r, string? currentUserId, SpendTokenMode mode)
    {
        var session = r.SessionId is null ? null : sessions.GetById(r.SessionId);
        var project = r.ProjectId is null ? null : projects.GetById(r.ProjectId);
        var task = r.TaskId is null ? null : tasks.GetById(r.TaskId);
        var persona = r.PersonaId is null ? null : personas.GetByIdInternal(r.PersonaId);
        // Компоненты токенов под режим: форма ответа не меняется, total == сумма компонент
        var p = Project(r, mode);
        return new SpendTurnDto(r.Id, r.Timestamp, r.OwnerId,
            r.OwnerId.Length == 0 ? "Система" : users.GetById(r.OwnerId)?.Username,
            r.SessionId, session?.Name, r.ProjectId, project?.Name,
            r.TaskId, task?.Title, r.PersonaId,
            persona is null ? null : $"{persona.Role} ({persona.Name})".Trim(),
            r.Provider, r.Model, r.Source, r.Label,
            new SpendTokensDto(p.Input, p.Output, p.CacheRead, p.CacheCreation, p.Total),
            r.Generations, r.DurationMs,
            Own: currentUserId is not null && Owns(r, currentUserId),
            Tier: SpendCostTiers.Of(r.Source, r.Provider, r.Model));
    }

    private sealed class Acc
    {
        private long _in, _out, _cr, _cc;
        public int Turns { get; private set; }
        public int Generations { get; private set; }

        public void Add(SpendSlice s)
        {
            _in += s.Input;
            _out += s.Output;
            _cr += s.CacheRead;
            _cc += s.CacheCreation;
            // Ход — это обращение к модели. Вызовы без токенов (генерация картинки, запрос
            // синтеза) идут своим счётчиком Generations: иначе один озвученный ответ добавлял
            // бы 5–10 «ходов» в сводки, виджет и бейдж чата
            if (!SpendSources.IsTokenless(s.Source)) Turns += s.Turns;
            Generations += s.Generations;
        }

        public SpendTokensDto Tokens() => new(_in, _out, _cr, _cc, _in + _out + _cr + _cc);
    }
}
