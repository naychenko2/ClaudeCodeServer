using System.Net;
using System.Text.Json;
using ClaudeHomeServer.Models;
using ClaudeHomeServer.Protocol;
using ClaudeHomeServer.Services;
using ClaudeHomeServer.Services.Access;
using ClaudeHomeServer.Services.ChatSearch;
using ClaudeHomeServer.Tests.Helpers;
using Microsoft.Extensions.DependencyInjection;

namespace ClaudeHomeServer.Tests.Services;

// REST-поиск по чатам (CS-4) на собранном приложении. Главный сторож шага — инвариант
// «ни один hit не отдаёт чужой/приватный чат»: владелец/участник/посторонний, private,
// отзыв/добавление членства, рубильник общих проектов, orphan, пустой actor. Плюс контракт:
// 400 invalid_query/cursor_mismatch, 404 чужой projectId, title→content ranking, одна
// строка на чат, cursor, candidate cap → complete=false, q=1 символ без FTS.
//
// Хост на класс: индекс готовится прямой записью ChatSearchIndex (hosted-цикл в Testing
// не поднимается), сессии/названия/архив/членство читаются живыми — как в проде.
[Trait("Category", "Host")]
public sealed class ChatSearchControllerTests : IClassFixture<ChatSearchControllerTests.Hosts>
{
    public sealed class Hosts : IDisposable
    {
        public TestWebApplicationFactory Factory { get; }

        public Hosts()
        {
            Factory = new TestWebApplicationFactory();
            // Рубильник общих проектов: членство участника оформляется только при нём.
            // Лимит поиска поднят, чтобы серия тестов класса не упиралась в 120/мин.
            Factory.ExtraConfig[SharedProjectsGate.SwitchKey] = "true";
            Factory.ExtraConfig["ChatSearch:RateLimit"] = "10000";
            Factory.ExtraConfig["ChatSearch:ConcurrencyLimit"] = "2";
        }

        public void Dispose() => Factory.Dispose();
    }

    private readonly TestWebApplicationFactory _factory;
    private readonly HttpClient _owner;
    private readonly HttpClient _editor;
    private readonly string _ownerId;
    private readonly string _editorId;
    private readonly string _projectId;
    private readonly ChatSearchIndex _index;
    private readonly ChatSearchService _service;

    public ChatSearchControllerTests(Hosts hosts)
    {
        _factory = hosts.Factory;
        var users = _factory.Services.GetRequiredService<UserStore>();
        _ownerId = users.FindByUsername(TestWebApplicationFactory.TestUsername)!.Id;
        _editorId = users.FindByUsername(TestWebApplicationFactory.SecondUsername)!.Id;
        users.SetFeatureFlag(_editorId, FeatureFlagKeys.SharedProjects, enabled: true);

        var root = Path.Combine(_factory.TempDir, "search-" + Guid.NewGuid().ToString("N")[..8]);
        Directory.CreateDirectory(root);
        _projectId = _factory.Services.GetRequiredService<ProjectManager>()
            .Create("Поиск", root, _ownerId, TestWebApplicationFactory.TestUsername).Id;

        _index = _factory.Services.GetRequiredService<ChatSearchIndex>();
        // Testing не поднимает hosted-цикл индексера: помечаем первичный reconcile, иначе
        // indexState навсегда «indexing» и complete=false у любого content-запроса.
        _factory.Services.GetRequiredService<ChatSearchIndexer>().MarkInitialReconcileDoneForTests();
        _service = _factory.Services.GetRequiredService<ChatSearchService>();

        _owner = _factory.CreateAuthenticatedClient();
        _editor = _factory.CreateAuthenticatedClient(
            TestWebApplicationFactory.SecondUsername, TestWebApplicationFactory.SecondPassword);
    }

    private SessionManager Sessions => _factory.Services.GetRequiredService<SessionManager>();
    private ProjectManager Projects => _factory.Services.GetRequiredService<ProjectManager>();
    private UserStore Users => _factory.Services.GetRequiredService<UserStore>();

    // ───── сид ─────

    private async Task<Session> PersonalChat(string name)
        => await Sessions.CreateChatAsync(_ownerId, ClaudeMode.AcceptEdits, name: name);

    private async Task<Session> ProjectChat(string name, string? privateToUserId = null)
        => await Sessions.CreateAsync(_projectId, ClaudeMode.AcceptEdits, name: name,
            privateToUserId: privateToUserId);

    private void SeedContent(Session chat, params StoredMessage[] messages)
    {
        var key = chat.ClaudeSessionId ?? chat.Id;
        var ownerHint = chat.ProjectId is null
            ? chat.OwnerId
            : Projects.GetById(chat.ProjectId)?.OwnerId;
        _index.UpsertChat(chat.Id, key, ownerHint, chat.ProjectId, messages);
    }

    private static StoredUserMessage Msg(string text, long? ts = 1) => new(text, timestamp: ts);

    // Уникальный маркер запроса: в классе живёт общий хост, искать нужно только свои чаты.
    private static string Token(string prefix) => prefix + Guid.NewGuid().ToString("N")[..8];

    private Task<HttpResponseMessage> Search(string query, HttpClient? client = null) =>
        (client ?? _owner).GetAsync("/api/chats/search?" + query);

    private static async Task<JsonElement> Body(HttpResponseMessage response) =>
        JsonSerializer.Deserialize<JsonElement>(await response.Content.ReadAsStringAsync());

    private static int Count(JsonElement body) => body.GetProperty("items").GetArrayLength();

    private static string Q(string value) => "q=" + Uri.EscapeDataString(value);

    // ───── инвариант видимости ─────

    [Fact]
    public async Task Владелец_находит_свой_личный_чат_и_его_сниппет()
    {
        var token = Token("личный");
        // Название без маркера: проверяем именно content-ветку и сниппет.
        var chat = await PersonalChat("Личный чат");
        SeedContent(chat, Msg("заметка про " + token + " в личной истории"));

        var body = await Body(await Search(Q(token)));

        body.GetProperty("contentSearched").GetBoolean().Should().BeTrue();
        body.GetProperty("indexState").GetString().Should().Be("ready");
        var item = body.GetProperty("items")[0];
        item.GetProperty("chat").GetProperty("id").GetString().Should().Be(chat.Id);
        item.GetProperty("match").GetProperty("kind").GetString().Should().Be("human");
        item.GetProperty("match").GetProperty("parts").EnumerateArray()
            .Any(p => p.GetProperty("match").GetBoolean() && p.GetProperty("text").GetString() == token)
            .Should().BeTrue("сниппет подсвечивает совпавшую часть");
    }

    [Fact]
    public async Task Чужой_личный_чат_не_отдаётся()
    {
        var token = Token("чужой");
        var foreign = await Sessions.CreateChatAsync(_editorId, ClaudeMode.AcceptEdits, name: "Чужой " + token);
        SeedContent(foreign, Msg("секрет " + token));

        var body = await Body(await Search(Q(token)));

        Count(body).Should().Be(0, "личный чат другого владельца не виден");
    }

    [Fact]
    public async Task Участник_общего_проекта_видит_чат_проекта_а_посторонний_нет()
    {
        var token = Token("общий");
        var chat = await ProjectChat("Проектный чат " + token);
        SeedContent(chat, Msg("обсуждение " + token));

        // Посторонний (не в членах): ни в global, ни в projectId.
        var strangerGlobal = await Body(await Search(Q(token), _editor));
        Count(strangerGlobal).Should().Be(0);
        (await Search("projectId=" + _projectId + "&" + Q(token), _editor)).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "чужой projectId — 404");

        // Участник: доступ к проекту и общий чат.
        Projects.SetMembers(_projectId,
        [
            new ProjectMember { UserId = _editorId, Role = ProjectRole.Editor, AddedBy = _ownerId },
        ]);
        var member = await Body(await Search("projectId=" + _projectId + "&" + Q(token), _editor));
        member.GetProperty("items")[0].GetProperty("chat").GetProperty("id").GetString()
            .Should().Be(chat.Id);
    }

    [Fact]
    public async Task Приватный_чат_виден_только_автору()
    {
        var token = Token("приват");
        Projects.SetMembers(_projectId,
        [
            new ProjectMember { UserId = _editorId, Role = ProjectRole.Editor, AddedBy = _ownerId },
        ]);
        var chat = await ProjectChat("Приватный " + token, privateToUserId: _editorId);
        SeedContent(chat, Msg("только для автора " + token));

        // Автор видит свой приватный проектный чат.
        var author = await Body(await Search("projectId=" + _projectId + "&" + Q(token), _editor));
        Count(author).Should().Be(1);

        // Владелец проекта — нет: приватность сильнее права на проект.
        var owner = await Body(await Search("projectId=" + _projectId + "&" + Q(token), _owner));
        Count(owner).Should().Be(0);
    }

    [Fact]
    public async Task Отзыв_членства_убирает_из_выдачи_и_добавление_возвращает()
    {
        var token = Token("членство");
        var chat = await ProjectChat("Чат членства " + token);
        SeedContent(chat, Msg("текст " + token));

        Projects.SetMembers(_projectId,
        [
            new ProjectMember { UserId = _editorId, Role = ProjectRole.Editor, AddedBy = _ownerId },
        ]);
        Count(await Body(await Search("projectId=" + _projectId + "&" + Q(token), _editor)))
            .Should().Be(1);

        Projects.SetMembers(_projectId, []);
        (await Search("projectId=" + _projectId + "&" + Q(token), _editor)).StatusCode
            .Should().Be(HttpStatusCode.NotFound, "членства нет — доступа к проекту нет");
        Count(await Body(await Search(Q(token), _editor)))
            .Should().Be(0, "в global отозванный чат тоже не виден");

        Projects.SetMembers(_projectId,
        [
            new ProjectMember { UserId = _editorId, Role = ProjectRole.Editor, AddedBy = _ownerId },
        ]);
        Count(await Body(await Search("projectId=" + _projectId + "&" + Q(token), _editor)))
            .Should().Be(1);
    }

    [Fact]
    public async Task Выключенный_рубильник_общих_проектов_скрывает_участнику()
    {
        var token = Token("рубильник");
        Projects.SetMembers(_projectId,
        [
            new ProjectMember { UserId = _editorId, Role = ProjectRole.Editor, AddedBy = _ownerId },
        ]);
        var chat = await ProjectChat("Чат рубильника " + token);
        SeedContent(chat, Msg("текст " + token));

        Users.SetFeatureFlag(_editorId, FeatureFlagKeys.SharedProjects, true);
        Count(await Body(await Search("projectId=" + _projectId + "&" + Q(token), _editor)))
            .Should().Be(1);

        try
        {
            Users.SetFeatureFlag(_editorId, FeatureFlagKeys.SharedProjects, false);
            (await Search("projectId=" + _projectId + "&" + Q(token), _editor)).StatusCode
                .Should().Be(HttpStatusCode.NotFound, "без флага доступ к общему проекту закрыт");
            Count(await Body(await Search(Q(token), _editor)))
                .Should().Be(0, "в global закрытый проект тоже не виден");
        }
        finally
        {
            Users.SetFeatureFlag(_editorId, FeatureFlagKeys.SharedProjects, true);
        }
    }

    [Fact]
    public async Task Удалённый_чат_не_отдаётся_даже_если_строки_индекса_остались()
    {
        var token = Token("орфан");
        var chat = await PersonalChat("Удаляемый " + token);
        SeedContent(chat, Msg("строка индекса " + token));
        Count(await Body(await Search(Q(token)))).Should().Be(1);

        await Sessions.DeleteAsync(chat.Id);

        Count(await Body(await Search(Q(token))))
            .Should().Be(0, "orphan-строки индекса не проходят живую видимость");
    }

    [Fact]
    public async Task Пустой_actor_fail_closed()
    {
        var token = Token("нулевой");
        var chat = await PersonalChat("Нулевой чат");
        SeedContent(chat, Msg("текст " + token));

        var personal = _service.Search(string.Empty,
            new ChatSearchRequest(token, null, Global: false, "exclude", 20, null));
        personal.Items.Should().BeEmpty();

        Action project = () => _service.Search(string.Empty,
            new ChatSearchRequest(token, _projectId, Global: false, "exclude", 20, null));
        project.Should().Throw<ChatSearchRequestException>()
            .Which.Status.Should().Be(404);
    }

    // ───── контракт запроса ─────

    [Fact]
    public async Task ProjectId_и_global_вместе_дают_400_invalid_query()
    {
        var response = await Search("projectId=" + _projectId + "&global=true&q=аб");

        response.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Body(response)).GetProperty("code").GetString().Should().Be("invalid_query");
    }

    [Fact]
    public async Task Кривые_параметры_дают_400_invalid_query()
    {
        foreach (var query in new[]
                 {
                     "q=" + new string('я', 201),
                     "q=аб&limit=0",
                     "q=аб&limit=51",
                     "q=аб&archived=young",
                 })
        {
            var response = await Search(query);
            response.StatusCode.Should().Be(HttpStatusCode.BadRequest, query);
            (await Body(response)).GetProperty("code").GetString().Should().Be("invalid_query", query);
        }
    }

    [Fact]
    public async Task Несуществующий_projectId_даёт_404()
    {
        var response = await Search("projectId=" + Guid.NewGuid() + "&q=аб");

        response.StatusCode.Should().Be(HttpStatusCode.NotFound);
        (await Body(response)).GetProperty("code").GetString().Should().Be("project_not_found");
    }

    [Fact]
    public async Task Кривой_и_чужой_курсор_дают_400_cursor_mismatch()
    {
        var bad = await Search("q=аб&cursor=!!!not-a-cursor");
        bad.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Body(bad)).GetProperty("code").GetString().Should().Be("cursor_mismatch");

        // Курсор, снятый с другого q, к текущему запросу не подходит (fingerprint).
        var token = Token("курсорчужой");
        var chat = await PersonalChat("Курсор " + token);
        SeedContent(chat, Msg("текст " + token));
        var first = await Body(await Search(Q(token) + "&limit=1"));
        var cursor = first.GetProperty("nextCursor").GetString();
        cursor.Should().NotBeNull();

        var mismatch = await Search("q=другойзапрос&limit=1&cursor=" + cursor);
        mismatch.StatusCode.Should().Be(HttpStatusCode.BadRequest);
        (await Body(mismatch)).GetProperty("code").GetString().Should().Be("cursor_mismatch");
    }

    [Fact]
    public async Task Один_символ_не_ходит_в_FTS_и_даёт_title_only()
    {
        var token = Token("символ");
        var chat = await PersonalChat("Чат " + token);
        SeedContent(chat, Msg("содержимое " + token));

        var before = _index.RankRowsRead;
        var body = await Body(await Search(Q("я")));

        _index.RankRowsRead.Should().Be(before, "content-ветка при одном Unicode-символе не вызывается");
        body.GetProperty("contentSearched").GetBoolean().Should().BeFalse();
    }

    [Fact]
    public async Task Title_заполнила_limit_contentSearched_false_и_FTS_не_трогали()
    {
        var token = Token("толькозаголовок");
        // Название с маркером занимает единственную строку страницы; у второго чата маркер
        // только в содержимом. limit полон title-веткой → content не искался, и ответ не
        // должен врать contentSearched=true (M3).
        await PersonalChat("Заголовок " + token);
        var contentOnly = await PersonalChat("Чат без маркера");
        SeedContent(contentOnly, Msg("текст " + token));

        var before = _index.RankRowsRead;
        var body = await Body(await Search(Q(token) + "&limit=1"));

        body.GetProperty("contentSearched").GetBoolean().Should().BeFalse(
            "title-ветка заняла весь limit — content-ветка не применялась");
        body.GetProperty("items").GetArrayLength().Should().Be(1);
        body.GetProperty("items")[0].GetProperty("match").ValueKind.Should().Be(JsonValueKind.Null);
        _index.RankRowsRead.Should().Be(before, "FTS не вызывался вовсе");
    }

    // ───── ранжирование и cursor ─────

    [Fact]
    public async Task Title_ранжируется_exact_затем_prefix_затем_substring()
    {
        var token = Token("зубр");
        var substring = await PersonalChat("большая " + token);
        var prefix = await PersonalChat(token + "ая");
        var exact = await PersonalChat(token);

        var body = await Body(await Search(Q(token) + "&limit=10"));
        var ids = body.GetProperty("items").EnumerateArray()
            .Select(i => i.GetProperty("chat").GetProperty("id").GetString()).ToList();

        ids.Should().ContainInOrder(exact.Id, prefix.Id, substring.Id);
        // У title-совпадения match = null: подсвечивается имя, а не фрагмент сообщения.
        body.GetProperty("items")[0].GetProperty("match").ValueKind.Should().Be(JsonValueKind.Null);
    }

    [Fact]
    public async Task Одна_строка_на_чат_и_content_ранжируется_свежестью_при_равном_bm25()
    {
        var token = Token("одна");
        // Названия без маркера: строка выдачи обязана появиться из content-ветки.
        var older = await PersonalChat("Старый чат");
        SeedContent(older, Msg("одинаковый " + token, ts: 100), Msg("одинаковый " + token, ts: 101));
        var newer = await PersonalChat("Новый чат");
        SeedContent(newer, Msg("одинаковый " + token, ts: 500));

        var body = await Body(await Search(Q(token) + "&limit=10"));
        var items = body.GetProperty("items").EnumerateArray().ToList();

        items.Should().HaveCount(2, "одна строка на чат, несмотря на два совпадения в первом");
        items[0].GetProperty("chat").GetProperty("id").GetString().Should().Be(newer.Id,
            "при равном bm25 свежий timestamp выше");
        items.Single(i => i.GetProperty("chat").GetProperty("id").GetString() == older.Id)
            .GetProperty("match").GetProperty("messageIndex").GetInt32().Should().Be(1);
    }

    [Fact]
    public async Task Cursor_продолжает_выдачу_без_пересечений()
    {
        var token = Token("страница");
        var first = await PersonalChat(token + " первая");
        var second = await PersonalChat(token + " вторая");

        var page1 = await Body(await Search(Q(token) + "&limit=1"));
        page1.GetProperty("items").GetArrayLength().Should().Be(1);
        page1.GetProperty("complete").GetBoolean().Should().BeFalse("страница усечена limit");
        var cursor = page1.GetProperty("nextCursor").GetString();
        cursor.Should().NotBeNull();
        var id1 = page1.GetProperty("items")[0].GetProperty("chat").GetProperty("id").GetString();

        var page2 = await Body(await Search(Q(token) + "&limit=1&cursor=" + cursor));
        page2.GetProperty("items").GetArrayLength().Should().Be(1);
        var id2 = page2.GetProperty("items")[0].GetProperty("chat").GetProperty("id").GetString();

        id2.Should().NotBe(id1);
        new[] { id1, id2 }.Should().BeEquivalentTo(new[] { first.Id, second.Id });
    }

    [Fact]
    public async Task Candidate_cap_даёт_complete_false()
    {
        var token = Token("потолок");
        for (var i = 0; i < 22; i++)
        {
            // Названия без маркера — иначе совпадения уйдут в title-ветку и FTS не вызовется.
            var chat = await PersonalChat("Потолок " + i);
            SeedContent(chat, Msg("совпадение " + token + " " + i));
        }

        var before = _index.RankRowsRead;
        var body = await Body(await Search(Q(token) + "&limit=1"));

        body.GetProperty("complete").GetBoolean().Should().BeFalse(
            "кандидаты усечены потолком limit + overfetch");
        body.GetProperty("nextCursor").GetString().Should().NotBeNull();
        (_index.RankRowsRead - before).Should().Be(1 + ChatSearchQuery.DefaultCandidateOverfetch,
            "первый этап прочитал ровно потолок кандидатов");
    }

    [Fact]
    public async Task Архив_исключён_по_умолчанию_и_доступен_по_запросу()
    {
        var token = Token("архив");
        var chat = await PersonalChat("Архивный " + token);
        SeedContent(chat, Msg("текст " + token));
        Sessions.SetArchived(chat.Id, archived: true, by: "user");

        Count(await Body(await Search(Q(token)))).Should().Be(0, "exclude — дефолт");
        Count(await Body(await Search(Q(token) + "&archived=only"))).Should().Be(1);
        Count(await Body(await Search(Q(token) + "&archived=include"))).Should().Be(1);
    }

    [Fact]
    public async Task Global_видит_проектный_чат_с_именем_проекта()
    {
        var token = Token("глобал");
        var chat = await ProjectChat("Глобальный " + token);
        SeedContent(chat, Msg("текст " + token));

        var body = await Body(await Search("global=true&" + Q(token)));
        var item = body.GetProperty("items")[0];
        item.GetProperty("chat").GetProperty("id").GetString().Should().Be(chat.Id);
        item.GetProperty("projectName").GetString().Should().Be("Поиск");
    }
}
