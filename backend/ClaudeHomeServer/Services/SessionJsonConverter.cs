using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using ClaudeHomeServer.Models;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace ClaudeHomeServer.Services;

// Вычисленные «связи» сессии (parentSessionId, taskDone) убраны из модели Session (Core,
// см. Session.cs) и дописываются здесь — на ГРАНИЦЕ СЕРИАЛИЗАЦИИ, один раз на весь MVC.
//
// Почему конвертер, а не проекция в контроллерах: Session уходит на фронт из ~26 точек
// (6 списочных + одиночные — переименование, архив, персона, участники, настройки,
// window-1m/drop, …). Пер-эндпоинтная проекция держалась дисциплиной вызова, и половина
// точек её не звала: фронт (ChatPanel.onSessionUpdated) подменяет объект чата ответом
// одиночного эндпоинта, и чат без parentSessionId выпадал из дерева после любой правки
// настроек. Конвертер типа снимает вопрос по построению: мимо него Session на wire не
// уходит — ни из Ok(session), ни из списка, ни из анонимного объекта с полем Session.
//
// Механика — «сериализуй Session как раньше и добавь два поля»: сериализуем в JsonObject
// КЛОНОМ тех же опций без этого конвертера (иначе рекурсия), дописываем поля, пишем узел.
// Клон, а не самодельные опции: правила wire (camelCase + enum строками) должны приходить
// из боевых MVC-опций, а не из второй копии, которая с ними разъедется.
//
// Регистрируется ТОЛЬКО в MVC-опциях (SessionJsonOptionsSetup). Стор sessions.json
// сериализуется своими опциями (SessionManager._jsonOpts), поэтому вычисленные поля в
// файл не попадают и чтение работает как прежде.
internal sealed class SessionJsonConverter(IServiceProvider services) : JsonConverter<Session>
{
    // Клон опций кэшируется вместе со СВОИМ источником в одном объекте: конвертер живёт в
    // singleton-опциях и зовётся из разных потоков, а два независимых поля (источник и клон)
    // при гонке могли бы склеиться в несовпадающую пару.
    private sealed record Inner(JsonSerializerOptions Source, JsonSerializerOptions Value);
    private Inner? _inner;

    // ITaskLookup резолвится лениво: опции MVC собираются при первом запросе, но конвертер
    // создаётся раньше — держать здесь готовый ITaskLookup значило бы тянуть TaskManager
    // в момент конфигурации опций. GetService, а не GetRequiredService: отсутствующий
    // lookup — штатный null-случай SessionTaskLinks (связи не резолвятся), а не 500.
    private ITaskLookup? Tasks => services.GetService(typeof(ITaskLookup)) as ITaskLookup;

    public override Session? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) =>
        JsonSerializer.Deserialize<Session>(ref reader, OptionsWithoutSelf(options));

    // Личное состояние чата (S1-7): участнику общего проекта вместо значений владельца уходят его
    // собственные отметки. Тот же довод, что у связей: мимо конвертера Session на wire не уходит.
    private ChatUserStateService? UserState => services.GetService(typeof(ChatUserStateService)) as ChatUserStateService;

    public override void Write(Utf8JsonWriter writer, Session value, JsonSerializerOptions options)
    {
        var tasks = Tasks;
        var json = (JsonObject)JsonSerializer.SerializeToNode(value, OptionsWithoutSelf(options))!;
        json["parentSessionId"] = SessionTaskLinks.ParentSessionId(value, tasks);
        json["taskDone"] = SessionTaskLinks.IsTaskDone(value, tasks);
        // Имя проекта — вычисленное поле на границе сериализации (тот же приём, что у связей):
        // нужно фронту для группировки списков чатов по проектам без второго запроса на проект.
        // Осиротевший чат (проект удалён) — null; ProjectManager не зарезолвлен (ранняя сборка
        // опций) — поле пропускается, фронт откатится на прежний вид.
        if (value.ProjectId is { } projectId
            && services.GetService(typeof(ProjectManager)) is ProjectManager projectManager)
            json["projectName"] = projectManager.GetById(projectId)?.Name;
        if (UserState?.ViewFor(value) is { } own)
        {
            json["lastReadAt"] = JsonSerializer.SerializeToNode(own.LastReadAt, OptionsWithoutSelf(options));
            json["isPinned"] = own.IsPinned;
            json["notificationsMuted"] = own.NotificationsMuted;
        }
        // Стадия и волна штаб-чата (фикс fc375297, ADR-043 I5): REST-снимок несёт
        // ВЫЧИСЛЕННЫЕ значения — тот же читатель TeamStageReader.Read/ReadWave, что у
        // live-события team_implement (TeamStateService.BroadcastTeamImplementAsync), но
        // зовётся через SessionManager.ReadTeamStageWireSnapshot: конвертер — root-тип и в
        // вертикаль Services.Team напрямую не ходит (сторож границ корня). Хранимого поля
        // Stage нет (I5), поэтому снимок считается из фазы и сырых фактов. Без SessionManager
        // поля пропускаются: фронт откатится на фолбэк 'idle', как до правки.
        if (value.TeamImplement is { } team && json["teamImplement"] is JsonObject teamNode)
            WriteTeamStage(value.Id, team, teamNode);
        foreach (var field in ServerOnlyFields) json.Remove(field);
        json.WriteTo(writer);
    }

    // Дописывает в узел teamImplement вычисленную стадию (wire-токен проекции) и номер
    // волны с плановым числом. Вычисление — за SessionManager.ReadTeamStageWireSnapshot:
    // root-тип не ходит в вертикаль Services.Team напрямую (сторож границ корня), а швы
    // штаба (ITeamHistoryStore/ITeamRunState) видны вертикали, не конвертеру; новых швов
    // не заведено (ADR-043 I7). Внутри SessionManager зовётся тот же TeamStageReader, что
    // у всех прочих точек чтения стадии.
    private void WriteTeamStage(string sessionId, SessionTeamImplement team, JsonObject teamNode)
    {
        // Лениво, как ITaskLookup: конвертер создаётся раньше сборки контейнера.
        var staff = services.GetService(typeof(SessionManager)) as SessionManager;
        if (staff is null) return;
        var snapshot = staff.ReadTeamStageWireSnapshot(sessionId, team);
        teamNode["stage"] = snapshot.Stage;
        teamNode["waveNumber"] = snapshot.WaveNumber;
        teamNode["plannedWaves"] = snapshot.PlannedWaves;
    }

    // Серверная кухня: в sessions.json живёт, на фронт не едет. Фронтовый тип Session этих
    // полей не объявляет, и нигде в frontend/ они не читаются (проверено поиском по именам).
    //  • committedFilePaths — пометки «зафиксировано в git»: в списке чатов около трети веса;
    //  • lastCostState — накопленный cost-state CLI для дельты расхода хода;
    //  • deviceWaitQueue — тексты сообщений, ждущих устройство локального проекта;
    //  • context — состав контекста чата (фронт берёт его отдельным GET …/context);
    //  • остальное — внутренние отметки: лок имени, миграции, онбординг, ручная группировка
    //    (фронт строит дерево по вычисленному parentSessionId), ветка/архив/worktree.
    // Добавляя поле в Session, которое нужно фронту, объявите его в types/index.ts и НЕ
    // вносите сюда; сторож — SessionListWireTests.
    internal static readonly string[] ServerOnlyFields =
    [
        "committedFilePaths", "lastCostState", "deviceWaitQueue", "context",
        "nameLocked", "personaSwitched", "archiveBatchId",
        "onboardingFinalized", "onboardingCreatedPersonaId", "branchedFromSessionId",
        "worktreeOwned", "parentOverrideId", "parentDetached",
    ];

    private JsonSerializerOptions OptionsWithoutSelf(JsonSerializerOptions options)
    {
        if (_inner is { } cached && ReferenceEquals(cached.Source, options)) return cached.Value;

        var clone = new JsonSerializerOptions(options);
        for (var i = clone.Converters.Count - 1; i >= 0; i--)
            if (clone.Converters[i] is SessionJsonConverter) clone.Converters.RemoveAt(i);
        _inner = new Inner(options, clone);
        return clone;
    }
}

// Регистрация конвертера в опциях MVC. IConfigureOptions, а не AddJsonOptions: конвертеру
// нужен IServiceProvider (ленивый ITaskLookup), а лямбда AddJsonOptions доступа к нему не имеет.
internal sealed class SessionJsonOptionsSetup(IServiceProvider services) : IConfigureOptions<JsonOptions>
{
    public void Configure(JsonOptions options) =>
        options.JsonSerializerOptions.Converters.Add(new SessionJsonConverter(services));
}

// Снимок вычисленной стадии и волны штаб-чата для узла teamImplement на wire. Возвращается
// SessionManager.ReadTeamStageWireSnapshot: вычисление (TeamStageReader) живёт в вертикали
// Services.Team, а конвертер — root-тип и в вертикаль не ходит (сторож границ корня).
// Стадия уже приведена к wire-токену (ToWireToken) — конвертер пишет её как есть.
internal sealed record TeamStageWireSnapshot(string Stage, int WaveNumber, int PlannedWaves);
